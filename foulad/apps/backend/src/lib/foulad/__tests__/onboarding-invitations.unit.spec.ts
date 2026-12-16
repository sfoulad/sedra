import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { TENANT_MODULE } from "../../../modules/tenant"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { consumeInvitation, expireInvitation, issueQaInvitations, revokeInvitations, QA_INVITATIONS_PENDING_TOTAL } from "../onboarding/invitations"
import { qaCleanup } from "../onboarding/qa"
import { handleBaseFor, usableReservedHandle } from "../onboarding/provisioning"
import { qaHandleRealOwners } from "../onboarding/qa-handle-audit"

/**
 * Registration invitation lifecycle (QA issue limits, the expired sweep, single use, conditional revocation) and the
 * QA clean-up, against an in-memory invitation table that answers the module's SQL statements.
 */
type Inv = { id: string; email: string | null; status: string; expires_at: Date; used_by?: string | null; deleted_at?: null }
const QA = /^qa-sedra-.*@example\.com$/

function fakeDb(rows: Inv[]) {
  let n = 0
  const raw = async (sql: string, p: any[] = []) => {
    const now = Date.now()
    const q = sql.replace(/\s+/g, " ")
    if (/pg_advisory_xact_lock/.test(q)) return { rows: [] }
    if (/set status = 'expired'/.test(q)) {
      const hit = rows.filter((r) => r.status === "pending" && r.expires_at.getTime() <= now && (!/like 'qa-sedra-/.test(q) || QA.test(r.email ?? "")) && (!/where id = \?/.test(q) || r.id === p[0]))
      hit.forEach((r) => (r.status = "expired"))
      return { rows: hit.map(({ id, email }) => ({ id, email })) }
    }
    if (/count\(\*\).* email = \?/.test(q)) return { rows: [{ n: rows.filter((r) => r.email === p[0] && ["pending", "used"].includes(r.status)).length }] }
    if (/count\(\*\)/.test(q)) return { rows: [{ n: rows.filter((r) => r.status === "pending" && QA.test(r.email ?? "")).length }] }
    if (/^insert/.test(q.trim())) { rows.push({ id: p[0], email: p[2], status: "pending", expires_at: p[4] }); return { rows: [] } }
    if (/set status = 'used'/.test(q)) {
      const r = rows.find((x) => x.id === p[1] && x.status === "pending" && x.expires_at.getTime() > now)
      if (r) { r.status = "used"; r.used_by = p[0] }
      return { rows: r ? [{ id: r.id, email: r.email }] : [] }
    }
    if (/set status = 'revoked'/.test(q)) {
      const hit = rows.filter((r) => p[0].includes(r.id) && r.status === "pending")
      hit.forEach((r) => (r.status = "revoked"))
      return { rows: hit.map(({ id, email }) => ({ id, email })) }
    }
    throw new Error(`unexpected SQL: ${q}`)
  }
  return { raw, transaction: async (fn: any) => fn({ raw }), nextId: () => `rinv_${++n}` }
}

function container(o: { rows?: Inv[]; tenants?: any[]; users?: Record<string, string>; listed?: (f: any) => Inv[] } = {}) {
  const rows = o.rows ?? []
  const audit: any[] = []
  const tenantUpdates: any[] = []
  const pg = fakeDb(rows)
  const services: Record<string, any> = {
    [ContainerRegistrationKeys.PG_CONNECTION]: pg,
    [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (a: any) => { audit.push(a); return a } },
    [TENANT_MODULE]: { listTenants: async (f: any = {}) => (o.tenants ?? []).filter((t) => !f.id || ([] as string[]).concat(f.id).includes(t.id)), updateTenants: async (u: any) => { tenantUpdates.push(u); return u } },
    [Modules.USER]: { listUsers: async (f: any) => ([] as string[]).concat(f.id).filter((id: string) => o.users?.[id]).map((id: string) => ({ id, email: o.users![id] })) },
    [ONBOARDING_MODULE]: {
      listRegistrationInvitations: async (f: any) => (o.listed ? o.listed(f) : rows.filter((r) => r.status === f.status && (!f.email || f.email.includes(r.email)))).map((r) => ({ ...r })),
    },
  }
  return { c: { resolve: (k: string) => services[k] }, rows, audit, tenantUpdates }
}
const events = (audit: any[], action: string) => audit.filter((a) => a.capability === `onboarding.registration_invitation.${action}`)
const days = (d: number) => new Date(Date.now() + d * 864e5)
const QA1 = "qa-sedra-unit-a@example.com", QA2 = "qa-sedra-unit-b@example.com"

describe("issueQaInvitations", () => {
  it("issues at most 5 per QA identity (pending + used count), refusing the request that would exceed it", async () => {
    const { c, rows, audit } = container()
    await issueQaInvitations(c, "qa_reviewer:u1", QA1, 4)
    rows[0].status = "used"
    await expect(issueQaInvitations(c, "qa_reviewer:u1", QA1, 2)).rejects.toMatchObject({ details: { reason: "qa_invitation_limit", existing: 4 } })
    const last = await issueQaInvitations(c, "qa_reviewer:u1", QA1, 1)
    expect(last.total).toBe(5)
    await expect(issueQaInvitations(c, "qa_reviewer:u1", QA1, 1)).rejects.toMatchObject({ details: { reason: "qa_invitation_limit" } })
    expect(rows.filter((r) => r.email === QA1)).toHaveLength(5)
    expect(events(audit, "created").map((e) => e.input_redacted.count)).toEqual([4, 1])
  })

  it("caps unused QA invitations at 50 across all QA identities", async () => {
    const rows: Inv[] = Array.from({ length: QA_INVITATIONS_PENDING_TOTAL - 1 }, (_, i) => ({ id: `old_${i}`, email: `qa-sedra-other-${i}@example.com`, status: "pending", expires_at: days(3) }))
    const { c } = container({ rows })
    await expect(issueQaInvitations(c, "qa_reviewer:u1", QA1, 2)).rejects.toMatchObject({ details: { reason: "qa_invitation_total_limit", pending: 49 } })
    await issueQaInvitations(c, "qa_reviewer:u1", QA1, 1)
    await expect(issueQaInvitations(c, "qa_reviewer:u1", QA2, 1)).rejects.toMatchObject({ details: { reason: "qa_invitation_total_limit", pending: 50 } })
  })

  it("sweeps expired QA invitations first (audited as expired), so they free the total; non-QA invitations are untouched", async () => {
    const rows: Inv[] = [
      ...Array.from({ length: QA_INVITATIONS_PENDING_TOTAL }, (_, i) => ({ id: `old_${i}`, email: `qa-sedra-other-${i}@example.com`, status: "pending", expires_at: days(i < 3 ? -1 : 3) })),
      { id: "real_1", email: "merchant@foulad.com", status: "pending", expires_at: days(-1) },
    ]
    const { c, audit } = container({ rows })
    const out = await issueQaInvitations(c, "qa_reviewer:u1", QA1, 3)
    expect(out.expired.map((r) => r.id)).toEqual(["old_0", "old_1", "old_2"])
    expect(rows.find((r) => r.id === "real_1")!.status).toBe("pending")
    const [exp] = events(audit, "expired")
    expect(exp.input_redacted.invitation_ids).toEqual(["old_0", "old_1", "old_2"])
    expect(exp.actor_type).toBe("system")
  })
})

describe("consumeInvitation", () => {
  it("is single use: the first caller wins, later calls (and expired invitations) are refused and not audited", async () => {
    const { c, rows, audit } = container({ rows: [{ id: "rinv_a", email: QA1, status: "pending", expires_at: days(1) }, { id: "rinv_old", email: QA1, status: "pending", expires_at: days(-1) }] })
    const [a, b] = await Promise.all([consumeInvitation(c, "rinv_a", "user_1"), consumeInvitation(c, "rinv_a", "user_2")])
    expect([a, b]).toEqual([true, false])
    expect(rows[0]).toMatchObject({ status: "used", used_by: "user_1" })
    expect(await consumeInvitation(c, "rinv_old", "user_1")).toBe(false)
    expect(events(audit, "used")).toHaveLength(1)
    expect(events(audit, "used")[0].input_redacted).toMatchObject({ invitation_id: "rinv_a", email: QA1 })
  })
})

describe("revokeInvitations", () => {
  it("revokes only invitations that are still pending and audits only those", async () => {
    const { c, rows, audit } = container({ rows: [{ id: "r1", email: QA1, status: "pending", expires_at: days(1) }, { id: "r2", email: QA1, status: "used", expires_at: days(1) }] })
    const out = await revokeInvitations(c, "user_admin", ["r1", "r2"], { kind: "admin" })
    expect(out.map((r) => r.id)).toEqual(["r1"])
    expect(rows.map((r) => r.status)).toEqual(["revoked", "used"])
    expect(events(audit, "revoked")[0].input_redacted).toEqual({ invitation_ids: ["r1"], emails: [QA1], kind: "admin" })
    expect(await revokeInvitations(c, "user_admin", ["r2"])).toEqual([])
    expect(events(audit, "revoked")).toHaveLength(1)
  })
})

describe("expireInvitation (code redeem)", () => {
  it("expires only a still-pending, past-expiry invitation and audits only when it changed a row", async () => {
    const { c, rows, audit } = container({ rows: [
      { id: "e1", email: QA1, status: "pending", expires_at: days(-1) },
      { id: "e2", email: QA1, status: "used", expires_at: days(-1) },
      { id: "e3", email: QA1, status: "pending", expires_at: days(1) },
      { id: "e4", email: QA2, status: "pending", expires_at: days(-1) },
    ] })
    expect(await expireInvitation(c, "e1")).toBe(true)
    expect(await expireInvitation(c, "e1")).toBe(false)
    expect(await expireInvitation(c, "e2")).toBe(false)
    expect(await expireInvitation(c, "e3")).toBe(false)
    expect(rows.map((r) => r.status)).toEqual(["expired", "used", "pending", "pending"])
    expect(events(audit, "expired").map((e) => e.input_redacted)).toEqual([{ invitation_ids: ["e1"], email: QA1 }])
  })
})

describe("qaCleanup", () => {
  const SUITE = "qa-sedra-suite-checklist-r1@example.com", SUITE2 = "qa-sedra-suite-checklist-r1-b@example.com"
  const APP = "qa-sedra-app-applicant-2@example.com"
  const users = { u_suite: SUITE, u_app: APP, u_owner: "qa-sedra-owner-1@example.com", u_real: "merchant@foulad.com" }
  const T = (id: string, handle: string, onboarding: any, extra: any = {}) => ({ id, handle, status: "active", settings: { onboarding, ...extra } })
  const tenants = [
    T("t_run", "qa-onb-a", { self_service: true, qa_plan: true, created_by: "u_suite" }),
    T("t_run2", "shop-x", { self_service: true, qa_plan: true, created_by: "u_suite" }, { test_business: true }),
    // Sedra-App's QA business (the regression found suspended in production): a reserved QA identity outside the suites.
    T("t_app", "qa-sedra-app-1", { self_service: true, qa_plan: true, created_by: "u_app" }),
    T("t_owner", "qa-onb-owner", { self_service: true, qa_plan: true, created_by: "u_owner" }),
    T("t_noplan", "qa-onb-b", { self_service: true, qa_plan: false, created_by: "u_suite" }),
    T("t_fixture", "qa-shop", {}),
    // A real business (not a test business) is never touched, even if its settings carry qa_plan.
    T("t_real", "consulting-real", { self_service: true, qa_plan: true, created_by: "u_suite" }),
  ]

  it("never suspends anything without an explicit list: no 'all QA businesses' mode (root cause of the qa-sedra-app-1 suspension)", async () => {
    const { c, tenantUpdates } = container({ tenants, users })
    await expect(qaCleanup(c, { id: "u_rv" }, {})).rejects.toMatchObject({ code: "invalid_input", details: { reason: "qa_cleanup_scope_required" } })
    await expect(qaCleanup(c, { id: "u_rv" }, { tenant_ids: [] })).rejects.toMatchObject({ details: { reason: "qa_cleanup_scope_required" } })
    expect((await qaCleanup(c, { id: "u_rv" }, { dry_run: true })).businesses).toEqual([])
    expect(tenantUpdates).toEqual([])
  })

  it("suspends exactly the listed businesses that a QA suite identity created; everything else is refused and untouched", async () => {
    const { c, tenantUpdates, audit } = container({ tenants, users })
    const r = await qaCleanup(c, { id: "u_rv" }, { tenant_ids: ["t_run", "t_app", "t_owner", "t_noplan", "t_fixture", "t_real", "t_missing", "t_run2"] })
    expect(r.businesses.map((b) => b.tenant_id)).toEqual(["t_run", "t_run2"])
    expect(tenantUpdates.map((u) => [u.id, u.status])).toEqual([["t_run", "suspended"], ["t_run2", "suspended"]])
    expect(r.refused).toEqual([
      { tenant_id: "t_app", reason: "not_created_by_qa_suite_identity" },
      { tenant_id: "t_owner", reason: "not_created_by_qa_suite_identity" },
      { tenant_id: "t_noplan", reason: "not_a_qa_business" },
      // qa-shop is a designated permanent QA business (qa-permanent.ts): refused before any other rule.
      { tenant_id: "t_fixture", reason: "permanent_qa_business" },
      { tenant_id: "t_real", reason: "not_a_qa_business" },
      { tenant_id: "t_missing", reason: "not_a_qa_business" },
    ])
    expect(audit.find((a) => a.capability === "qa.cleanup").input_redacted.businesses).toEqual(["qa-onb-a", "shop-x"])
    // The Sedra-App business stays active whatever list a run sends.
    expect(tenantUpdates.some((u) => u.id === "t_app")).toBe(false)
  })

  it("dry run lists without changing anything", async () => {
    const { c, tenantUpdates } = container({ tenants, users })
    const r = await qaCleanup(c, { id: "u_rv" }, { dry_run: true, tenant_ids: ["t_run", "t_app"] })
    expect(r.businesses).toEqual([{ tenant_id: "t_run", handle: "qa-onb-a", status: "active" }])
    expect(r.refused).toEqual([{ tenant_id: "t_app", reason: "not_created_by_qa_suite_identity" }])
    expect(tenantUpdates).toEqual([])
  })

  it("revokes only the listed QA suite identities' unused invitations (never other QA identities or real emails)", async () => {
    const rows: Inv[] = [
      { id: "a1", email: SUITE, status: "pending", expires_at: days(1) },
      { id: "b1", email: SUITE2, status: "pending", expires_at: days(1) },
      { id: "app", email: "qa-sedra-app-onboarding-1@example.com", status: "pending", expires_at: days(1) },
      { id: "real", email: "merchant@foulad.com", status: "pending", expires_at: days(1) },
    ]
    const { c, audit } = container({ rows, tenants: [] })
    const dry = await qaCleanup(c, { id: "u_rv" }, { dry_run: true, emails: [SUITE.toUpperCase()] })
    expect(dry).toMatchObject({ invitations_pending: 1, invitations_revoked: 0 })
    expect(rows.map((r) => r.status)).toEqual(["pending", "pending", "pending", "pending"])
    const r = await qaCleanup(c, { id: "u_rv" }, { emails: [SUITE, "qa-sedra-app-onboarding-1@example.com"] })
    expect(r.invitations_revoked).toBe(1)
    expect(rows.map((x) => x.status)).toEqual(["revoked", "pending", "pending", "pending"])
    expect(events(audit, "revoked")[0]).toMatchObject({ actor_id: "qa_reviewer:u_rv", input_redacted: { invitation_ids: ["a1"], emails: [SUITE] } })
  })

  it("an invitation used between listing and revocation stays used and gets no revoked event", async () => {
    const rows: Inv[] = [{ id: "a1", email: SUITE, status: "pending", expires_at: days(1) }, { id: "a2", email: SUITE, status: "pending", expires_at: days(1) }]
    const { c, audit } = container({ rows, tenants: [], listed: () => { const snap = rows.map((r) => ({ ...r })); rows[0].status = "used"; return snap } })
    const r = await qaCleanup(c, { id: "u_rv" }, { emails: [SUITE] })
    expect(r.invitations_revoked).toBe(1)
    expect(rows.map((x) => x.status)).toEqual(["used", "revoked"])
    expect(events(audit, "revoked")[0].input_redacted.invitation_ids).toEqual(["a2"])
  })
})

describe("self-service handles", () => {
  it("a real identity never gets a qa- (test) or sedra… (reserved) handle", () => {
    expect(handleBaseFor("QA Consulting", false)).toBe("shop-qa-consulting")
    expect(handleBaseFor("QA", false)).toBe("shop-qa")
    expect(handleBaseFor("Sedra Flowers", false)).toBe("shop-sedra-flowers")
    expect(handleBaseFor("Qatar Pearls", false)).toBe("qatar-pearls")
    expect(handleBaseFor("Q.A. Consulting", false)).toBe("q-a-consulting")
    expect(handleBaseFor("QA ".repeat(20), false)).toMatch(/^shop-qa-[a-z0-9-]*[a-z0-9]$/)
    expect(handleBaseFor("QA ".repeat(20), false).length).toBeLessThanOrEqual(36)
  })
  it("test identities keep qa- handles", () => {
    expect(handleBaseFor("QA Onb Main 1a2b", true)).toBe("qa-onb-main-1a2b")
  })
})

describe("reserved handles saved before the fix", () => {
  const tenants = (rows: any[]) => ({ listTenants: async (f: any) => rows.filter((t) => t.handle === f.handle) })
  it("a qa-/sedra… handle saved for a real identity is recomputed unless this application already owns that business", async () => {
    expect(await usableReservedHandle(tenants([]), "qa-consulting", "app_1", false)).toBe("")
    expect(await usableReservedHandle(tenants([]), "sedra-flowers", "app_1", false)).toBe("")
    expect(await usableReservedHandle(tenants([{ handle: "qa-consulting", settings: { onboarding: { application_id: "app_other" } } }]), "qa-consulting", "app_1", false)).toBe("")
    expect(await usableReservedHandle(tenants([{ handle: "qa-consulting", settings: { onboarding: { application_id: "app_1" } } }]), "qa-consulting", "app_1", false)).toBe("qa-consulting")
  })
  it("other handles, and test identities, keep the saved handle", async () => {
    expect(await usableReservedHandle(tenants([]), "consulting", "app_1", false)).toBe("consulting")
    expect(await usableReservedHandle(tenants([]), "qa-onb-main", "app_1", true)).toBe("qa-onb-main")
    expect(await usableReservedHandle(tenants([]), undefined, "app_1", false)).toBe("")
  })
})

describe("qaHandleRealOwners (read-only audit)", () => {
  it("lists qa- businesses with an owner who is not a test identity, and changes nothing", async () => {
    const users: Record<string, string> = { u_real: "owner@foulad.com", u_qa: "qa-sedra-x@example.com" }
    const writes: any[] = []
    const svc: any = {
      listTenants: async () => [
        { id: "t1", handle: "qa-consulting", status: "active", settings: { onboarding: { self_service: true } } },
        { id: "t2", handle: "qa-onb-main", status: "active", settings: { test_business: true } },
        { id: "t3", handle: "consulting", status: "active", settings: {} },
      ],
      listTenantMembers: async (f: any) => ({ t1: [{ actor_id: "u_real" }], t2: [{ actor_id: "u_qa" }], t3: [{ actor_id: "u_real" }] } as any)[f.tenant_id],
      updateTenants: async (u: any) => writes.push(u),
      listUsers: async (f: any) => [{ id: f.id, email: users[f.id] }],
      listPhoneVerifications: async () => [],
    }
    const r = await qaHandleRealOwners({ resolve: () => svc })
    expect(r).toEqual({ checked: 3, qa_handles: 2, real_owner_tenants: [{ tenant_id: "t1", handle: "qa-consulting", status: "active", self_service: true, test_business_flag: false, real_owner_user_ids: ["u_real"] }] })
    expect(writes).toEqual([])
  })
})
