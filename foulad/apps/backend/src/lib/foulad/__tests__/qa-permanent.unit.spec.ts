import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { qaCleanup } from "../onboarding/qa"
import { adminDecide, processExpiries } from "../onboarding/verification"
import { issueApiClient, revokeApiClient } from "../api-clients"
import { qaSessionTag } from "../onboarding/qa-suite-identity"
import { revokeConnection, revokeConnectionsAuthorizedBy } from "../ai-connections"
import { PERMANENT_QA_BUSINESSES, isPermanentQaBusiness } from "../onboarding/qa-permanent"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { redeemInvitationCode, userForIdentity } from "../app-auth"

/**
 * Designated permanent QA businesses (owner, 2026-11-30): no automated or QA path may suspend or otherwise disable
 * them. Every refusal carries reason permanent_qa_business and is logged.
 */
const SUITE = "qa-sedra-suite-checklist-r1@example.com"
const USERS: Record<string, string> = { u_suite: SUITE, u_qa: "superadmin@foulad-os.test", u_other: "qa-sedra-app-applicant-2@example.com", u_leaving: "qa-sedra-app-manager-1@example.com" }
const T = (id: string, handle: string, onboarding: any = {}, extra: any = {}) => ({ id, handle, status: "active", settings: { onboarding, ...extra } })
// Defence in depth: qa-market and qa-sedra-app-1 are given a QA suite identity as creator here, so #69's suite-only
// rule alone would suspend them. Only the permanent-business check stops it; removing that check fails these tests.
// All flagged test_business, as in production: QA sessions only reach flagged QA businesses (qa-scope.ts).
const TENANTS = [
  T("ten_shop", "qa-shop", {}, { test_business: true }),
  T("ten_market", "qa-market", { self_service: true, qa_plan: true, created_by: "u_suite" }, { test_business: true }),
  T("ten_01M8H7213HZ8F8QN21A9WFA61M", "qa-sedra-app-1", { self_service: true, qa_plan: true, created_by: "u_suite" }, { test_business: true }),
  T("ten_run", "qa-onb-run", { self_service: true, qa_plan: true, created_by: "u_suite" }, { test_business: true }),
]

function container() {
  const audits: any[] = []
  const updates: any[] = []
  const clientUpdates: any[] = []
  const issued = new Map<string, any>()
  const services: Record<string, any> = {
    [TENANT_MODULE]: {
      retrieveTenant: async (id: string) => { const t = TENANTS.find((x) => x.id === id); if (!t) throw new Error("not found"); return t },
      updateTenants: async (u: any) => { updates.push(u); return u },
      // apic_suite: issued by a QA suite identity; apic_mine: issued by the QA session's own (non-suite) identity.
      listApiClients: async (f: any) => [issued.get(f.id) ?? { id: f.id, status: "active", scopes: { scopes: [] }, created_by: f.id === "apic_suite" ? "u_suite" : f.id === "apic_mine" ? "u_qa" : "u_other" }],
      listTenants: async (f: any = {}) => TENANTS.filter((t) => (f.handle ? t.handle === f.handle : !f.id || ([] as string[]).concat(f.id).includes(t.id))),
      createApiClients: async (d: any) => { const cl = { id: `apic_new${issued.size + 1}`, status: "active", ...d }; issued.set(cl.id, cl); return cl },
      createTenantMembers: async () => [],
      listTenantMembers: async () => [{ tenant_id: "ten_shop", actor_type: "api_client", role: "manager" }],
      updateApiClients: async (u: any) => { clientUpdates.push(u); return u },
    },
    [Modules.USER]: { listUsers: async (f: any) => ([] as string[]).concat(f.id).map((id) => ({ id, email: USERS[id] })).filter((u) => u.email) },
    [ONBOARDING_MODULE]: { listRegistrationInvitations: async () => [] },
    [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (a: any) => { audits.push(a); return a }, listAuditLogs: async (f: any) => audits.filter((a) => a.tenant_id === f.tenant_id && a.capability === f.capability) },
    logger: { warn() {}, error() {}, info() {} },
  }
  return { c: { resolve: (k: string) => services[k] }, audits, updates, clientUpdates }
}
const refusals = (audits: any[]) => audits.filter((a) => a.capability === "qa.permanent_business.refused")

describe("permanent QA businesses", () => {
  it("the designated list: qa-shop and qa-market by handle, qa-sedra-app-1 by id; noqat and arab-backup are not in it", () => {
    expect(PERMANENT_QA_BUSINESSES.map((p) => p.handle)).toEqual(["qa-shop", "qa-market", "qa-sedra-app-1"])
    expect(isPermanentQaBusiness({ id: "ten_x", handle: "qa-shop" })).toBe(true)
    expect(isPermanentQaBusiness({ id: "ten_01M8H7213HZ8F8QN21A9WFA61M", handle: "renamed" })).toBe(true)
    // Matched by id where known: another business that takes the handle later is not protected by mistake.
    expect(isPermanentQaBusiness({ id: "ten_other", handle: "qa-sedra-app-1" })).toBe(false)
    expect(isPermanentQaBusiness({ id: "ten_n", handle: "noqat" })).toBe(false)
    expect(isPermanentQaBusiness({ id: "ten_a", handle: "arab-backup" })).toBe(false)
  })

  it("clean-up listing the permanent businesses refuses them (permanent_qa_business, logged); a suite-created business is still suspended", async () => {
    const { c, audits, updates } = container()
    const r = await qaCleanup(c, { id: "u_rv" }, { tenant_ids: ["ten_shop", "ten_market", "ten_01M8H7213HZ8F8QN21A9WFA61M", "ten_run"] })
    expect(r.refused).toEqual([
      { tenant_id: "ten_shop", reason: "permanent_qa_business" },
      { tenant_id: "ten_market", reason: "permanent_qa_business" },
      { tenant_id: "ten_01M8H7213HZ8F8QN21A9WFA61M", reason: "permanent_qa_business" },
    ])
    expect(r.businesses).toEqual([{ tenant_id: "ten_run", handle: "qa-onb-run", status: "suspended" }])
    expect(updates.map((u) => [u.id, u.status])).toEqual([["ten_run", "suspended"]])
    expect(refusals(audits).map((a) => [a.input_redacted.handle, a.input_redacted.action, a.status])).toEqual([
      ["qa-shop", "qa.cleanup", "denied"], ["qa-market", "qa.cleanup", "denied"], ["qa-sedra-app-1", "qa.cleanup", "denied"],
    ])
  })

  it("a QA reviewer's verification suspend, revoke or reject on a permanent business is refused and logged", async () => {
    const { c, audits, updates } = container()
    const reviewer = { type: "user", id: "u_rv", qaReviewer: true, platformAdmin: false } as any
    for (const [tenant, decision] of [["ten_shop", "suspend"], ["ten_01M8H7213HZ8F8QN21A9WFA61M", "suspend"], ["ten_market", "revoke"], ["ten_shop", "reject"]] as const) {
      await expect(adminDecide(c, reviewer, tenant, { decision, reason: "QA" })).rejects.toMatchObject({ code: "forbidden", details: { reason: "permanent_qa_business" } })
    }
    expect(refusals(audits).map((a) => a.input_redacted.action)).toEqual(["verification.suspend", "verification.suspend", "verification.revoke", "verification.reject"])
    expect(updates).toEqual([])
  })

  it("a QA session cannot revoke a permanent business's credentials unless a QA suite identity issued them", async () => {
    const { c, clientUpdates } = container()
    const qa = { type: "user", id: "u_qa", qaSession: true, platformAdmin: false, memberships: { ten_shop: "owner" }, scopes: "*" } as any
    await expect(revokeApiClient(c as any, qa, "apic_operator")).rejects.toMatchObject({ details: { reason: "permanent_qa_business" } })
    // Not even a client the same identity issued: the exception is for suite identities only.
    await expect(revokeApiClient(c as any, qa, "apic_mine")).rejects.toMatchObject({ details: { reason: "permanent_qa_business" } })
    expect(clientUpdates).toEqual([])
    expect(await revokeApiClient(c as any, qa, "apic_suite")).toEqual({ id: "apic_suite", status: "revoked" })
    // An owner signed in normally (not a QA session) is not affected.
    const ownerActor = { ...qa, qaSession: undefined }
    expect(await revokeApiClient(c as any, ownerActor, "apic_operator")).toEqual({ id: "apic_operator", status: "revoked" })
  })

  it("a client issued in a QA session can be revoked by that same session, not by another session of the same identity", async () => {
    const { c, clientUpdates } = container()
    const session1 = { type: "user", id: "u_qa", qaSession: true, qaSessionId: "sess_1", platformAdmin: false, memberships: { ten_shop: "owner" }, scopes: "*" } as any
    const session2 = { ...session1, qaSessionId: "sess_2" }
    const iss = await issueApiClient(c as any, session1, { name: "QA key", kind: "ai_assistant", preset: "read_only", tenants: [{ tenant: "qa-shop", role: "viewer" }], expires_in_days: 1 } as any)
    // The tag is a hash of the session id, never the id itself.
    const stored = (await (c.resolve(TENANT_MODULE) as any).listApiClients({ id: iss.api_client.id }))[0]
    expect(stored.scopes.issued_in_qa_session).toBe(qaSessionTag("sess_1"))
    expect(JSON.stringify(stored.scopes)).not.toContain("sess_1")
    await expect(revokeApiClient(c as any, session2, iss.api_client.id)).rejects.toMatchObject({ details: { reason: "permanent_qa_business" } })
    expect(clientUpdates).toEqual([])
    expect(await revokeApiClient(c as any, session1, iss.api_client.id)).toEqual({ id: iss.api_client.id, status: "revoked" })
    // A client issued outside a QA session carries no tag, so no QA session can claim it.
    const normal = await issueApiClient(c as any, { ...session1, qaSession: undefined, qaSessionId: undefined }, { name: "Owner key", kind: "ai_assistant", preset: "read_only", tenants: [{ tenant: "qa-shop", role: "viewer" }], expires_in_days: 1 } as any)
    await expect(revokeApiClient(c as any, session1, normal.api_client.id)).rejects.toMatchObject({ details: { reason: "permanent_qa_business" } })
  })

  it("the licence-expiry job never expires a permanent QA business (skipped and logged); other businesses still expire", async () => {
    const { c, audits } = container()
    const past = new Date(Date.now() - 2 * 864e5)
    const rows = [
      { id: "ver_shop", tenant_id: "ten_shop", status: "verified", country_code: "bh", licence_expires_at: past },
      { id: "ver_run", tenant_id: "ten_run", status: "verified", country_code: "bh", licence_expires_at: past },
    ]
    const changed: any[] = []
    // Anything else the job touches (events, notifications) is a no-op recorder.
    const anyModule = new Proxy({}, { get: (_t, k) => async (...a: any[]) => { if (k === "updateBusinessVerifications") changed.push(a[0]); return [] } })
    const base = c.resolve
    const cc = { resolve: (k: string) => {
      if (k === ONBOARDING_MODULE) return new Proxy({}, { get: (_t, m) => m === "listBusinessVerifications" ? async () => rows : m === "listOnboardingSettings" ? async () => [] : (anyModule as any)[m] })
      return base(k) ?? anyModule
    } }
    const out: any = await processExpiries(cc, new Date())
    // The next daily run skips it again but does not log it again (once per business and licence date).
    const again: any = await processExpiries(cc, new Date())
    expect(again.skipped_permanent_qa).toBe(1)
    expect(out.skipped_permanent_qa).toBe(1)
    expect(out.expired).toBe(1)
    expect(changed.some((u) => u.id === "ver_shop")).toBe(false)
    expect(changed.some((u) => u.id === "ver_run" && u.status === "expired")).toBe(true)
    expect(refusals(audits).map((a) => [a.input_redacted.handle, a.input_redacted.action, a.actor_id])).toEqual([["qa-shop", "verification.expire", "system:verification-expiry"]])
  })
})

describe("AI connections on a team change by a QA session (revokeConnectionsAuthorizedBy)", () => {
  // u_leaving authorized two connections: c_app (issued by Sedra-App's identity) and c_suite (issued by a suite identity).
  function conn(tenantId: string) {
    const audits: any[] = []
    const revoked: string[] = []
    const clients = [
      { id: "c_app", kind: "ai_assistant", status: "active", created_by: "u_other", scopes: { connected: { authorized_by: "u_leaving" } } },
      { id: "c_suite", kind: "ai_assistant", status: "active", created_by: "u_suite", scopes: { connected: { authorized_by: "u_leaving" } } },
      // Issued by the QA session that now removes the member (same session): it may go.
      { id: "c_session", kind: "ai_assistant", status: "active", created_by: "u_qa", scopes: { issued_in_qa_session: qaSessionTag("sess_1"), connected: { authorized_by: "u_leaving" } } },
    ]
    const services: Record<string, any> = {
    // Invitation acceptance by an existing member runs under the per-business owner lock (an advisory lock on a pg transaction): a stub connection that grants it.
    [ContainerRegistrationKeys.PG_CONNECTION]: { raw: async () => ({ rows: [] }), transaction: async (fn: any) => fn({ raw: async () => ({ rows: [] }) }) },
      [TENANT_MODULE]: {
        listTenants: async (f: any) => TENANTS.filter((t) => ([] as string[]).concat(f.id).includes(t.id)),
        listTenantMembers: async (f: any) => f.actor_id ? [{ id: `m_${f.actor_id}`, tenant_id: tenantId, actor_id: f.actor_id }] : f.actor_type === "api_client" ? clients.map((cl) => ({ id: `m_${cl.id}`, tenant_id: tenantId, actor_id: cl.id })) : [],
        listApiClients: async () => clients,
        updateApiClients: async (u: any) => { revoked.push(u.id); return u },
        deleteTenantMembers: async () => undefined,
      },
      [Modules.USER]: { listUsers: async (f: any) => ([] as string[]).concat(f.id).map((id) => ({ id, email: USERS[id] })).filter((u) => u.email) },
      [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (a: any) => { audits.push(a); return a } },
    }
    return { c: { resolve: (k: string) => services[k] ?? new Proxy({}, { get: () => async () => [] }) }, audits, revoked }
  }
  const qa = { type: "user", id: "u_qa", qaSession: true, qaSessionId: "sess_1", platformAdmin: false } as any

  it("on a permanent business, a QA session's member removal revokes only suite-issued or same-session connections; the rest stay active and are audited", async () => {
    const { c, audits, revoked } = conn("ten_01M8H7213HZ8F8QN21A9WFA61M")
    const r = await revokeConnectionsAuthorizedBy(c, "ten_01M8H7213HZ8F8QN21A9WFA61M", "u_leaving", "member_removed", qa)
    expect([...revoked].sort()).toEqual(["c_session", "c_suite"])
    expect(r.skipped).toEqual(["c_app"])
    // Another session of the same identity keeps the session-issued connection active.
    const other = conn("ten_01M8H7213HZ8F8QN21A9WFA61M")
    const r2 = await revokeConnectionsAuthorizedBy(other.c, "ten_01M8H7213HZ8F8QN21A9WFA61M", "u_leaving", "member_removed", { ...qa, qaSessionId: "sess_2" })
    expect(other.revoked).toEqual(["c_suite"])
    expect([...(r2.skipped ?? [])].sort()).toEqual(["c_app", "c_session"])
    const skip = audits.find((a) => a.capability === "qa.permanent_business.revocation_skipped")
    expect(skip).toMatchObject({ tenant_id: "ten_01M8H7213HZ8F8QN21A9WFA61M", status: "denied", input_redacted: { kept_active: ["c_app"], handle: "qa-sedra-app-1", why: "permanent_qa_business" } })
  })

  it("real owners and platform admins keep the normal behaviour; QA sessions on other businesses too", async () => {
    for (const [tenant, actor] of [["ten_shop", { type: "user", id: "u_owner", platformAdmin: false }], ["ten_shop", { type: "user", id: "u_admin", platformAdmin: true, qaSession: true }], ["ten_run", qa]] as const) {
      const { c, audits, revoked } = conn(tenant)
      const r = await revokeConnectionsAuthorizedBy(c, tenant, "u_leaving", "member_removed", actor as any)
      expect(revoked.sort()).toEqual(["c_app", "c_session", "c_suite"])
      expect(r.skipped).toBeUndefined()
      expect(audits.some((a) => a.capability === "qa.permanent_business.revocation_skipped")).toBe(false)
    }
  })
})

describe("AI connections on an invitation demotion by a QA session (acceptInvitation)", () => {
  // u_leaving owns the business and authorized three connections; a pending invitation takes them down to manager.
  const PERM = "ten_01M8H7213HZ8F8QN21A9WFA61M"
  function inviteFixture(tenantId: string) {
    const audits: any[] = []
    const revoked: string[] = []
    const roleChanges: any[] = []
    const accepted: any[] = []
    const clients = [
      { id: "c_app", kind: "ai_assistant", status: "active", created_by: "u_other", scopes: { connected: { authorized_by: "u_leaving" } } },
      { id: "c_suite", kind: "ai_assistant", status: "active", created_by: "u_suite", scopes: { connected: { authorized_by: "u_leaving" } } },
      { id: "c_session", kind: "ai_assistant", status: "active", created_by: "u_qa", scopes: { issued_in_qa_session: qaSessionTag("sess_1"), connected: { authorized_by: "u_leaving" } } },
    ]
    const inv = { id: "inv_1", tenant_id: tenantId, email: USERS.u_leaving, role: "manager", status: "pending", expires_at: new Date(Date.now() + 3600_000).toISOString() }
    const services: Record<string, any> = {
    // Invitation acceptance by an existing member runs under the per-business owner lock (an advisory lock on a pg transaction): a stub connection that grants it.
    [ContainerRegistrationKeys.PG_CONNECTION]: { raw: async () => ({ rows: [] }), transaction: async (fn: any) => fn({ raw: async () => ({ rows: [] }) }) },
      [APP_ACCESS_MODULE]: {
        listAppIdentities: async () => [{ id: "ident_1", user_id: "u_leaving" }],
        updateAppIdentities: async (u: any) => u,
        listInvitations: async () => [inv],
        updateInvitations: async (u: any) => { accepted.push(u); return u },
      },
      [TENANT_MODULE]: {
        listTenants: async (f: any) => TENANTS.filter((t) => ([] as string[]).concat(f.id).includes(t.id)),
        listTenantMembers: async (f: any) => {
          // A second owner remains, so the demotion is allowed (the last owner is never demoted by an invitation).
          if (f.actor_type === "user" && f.role === "owner") return [{ id: "m_owner", role: "owner" }, { id: "m_owner2", role: "owner" }]
          if (f.actor_type === "user" && f.actor_id === "u_leaving") return [{ id: "m_owner", tenant_id: tenantId, actor_type: "user", actor_id: "u_leaving", role: "owner" }]
          if (f.actor_type === "api_client" && !f.actor_id) return clients.map((cl) => ({ id: `m_${cl.id}`, tenant_id: tenantId, actor_id: cl.id }))
          if (f.actor_type === "api_client") return [{ id: `m_${f.actor_id}`, tenant_id: tenantId, actor_id: f.actor_id }]
          return []
        },
        updateTenantMembers: async (u: any) => { roleChanges.push(u); return u },
        listApiClients: async () => clients,
        updateApiClients: async (u: any) => { revoked.push(u.id); return u },
        deleteTenantMembers: async () => undefined,
        listPlatformAdmins: async () => [],
      },
      [Modules.USER]: { listUsers: async (f: any) => ([] as string[]).concat(f.id).map((id) => ({ id, email: USERS[id] })).filter((u) => u.email) },
      [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (a: any) => { audits.push(a); return a } },
    }
    return { c: { resolve: (k: string) => services[k] ?? new Proxy({}, { get: () => async () => [] }) }, audits, revoked, roleChanges, accepted }
  }
  const skipped = (audits: any[]) => audits.filter((a) => a.capability === "qa.permanent_business.revocation_skipped")
  const qaOwner = { type: "user", id: "u_leaving", scopes: "*", memberships: {}, qaSession: true, qaSessionId: "sess_1", platformAdmin: false } as any

  it("a QA session redeeming a demoting code on a permanent business keeps others' connections and audits the skip", async () => {
    const f = inviteFixture(PERM)
    await redeemInvitationCode(f.c, "SDR-ABCD-EFGH", "u_leaving", qaOwner)
    expect(f.roleChanges).toEqual([expect.objectContaining({ id: "m_owner", role: "manager" })])
    expect([...f.revoked].sort()).toEqual(["c_session", "c_suite"])
    expect(skipped(f.audits)).toEqual([expect.objectContaining({ tenant_id: PERM, status: "denied", actor_id: "user.qa:u_leaving", input_redacted: expect.objectContaining({ reason: "owner_role_removed", kept_active: ["c_app"], why: "permanent_qa_business" }) })])
  })

  it("a QA sign-in that applies a demoting invitation on a permanent business keeps others' connections and audits the skip", async () => {
    const f = inviteFixture(PERM)
    await userForIdentity(f.c as any, { provider: "dev", subject: `dev:${USERS.u_leaving}`, email: USERS.u_leaving, emailVerified: true, emailAuthoritative: true, privateRelay: false, credential: "qa" } as any)
    expect(f.accepted).toEqual([expect.objectContaining({ id: "inv_1", status: "accepted" })])
    // No session exists yet at sign-in, so only suite-issued connections may go.
    expect(f.revoked).toEqual(["c_suite"])
    expect(skipped(f.audits)[0]).toMatchObject({ tenant_id: PERM, input_redacted: { reason: "owner_role_removed" } })
    expect([...skipped(f.audits)[0].input_redacted.kept_active].sort()).toEqual(["c_app", "c_session"])
  })

  it("a non-QA demotion still revokes every connection the owner authorized (redeem and sign-in), even on a permanent business", async () => {
    const realOwner = { type: "user", id: "u_leaving", scopes: "*", memberships: {}, platformAdmin: false } as any
    const admin = { ...qaOwner, platformAdmin: true }
    for (const actor of [realOwner, admin, undefined]) {
      const f = inviteFixture(PERM)
      await redeemInvitationCode(f.c, "SDR-ABCD-EFGH", "u_leaving", actor)
      expect(f.revoked.sort()).toEqual(["c_app", "c_session", "c_suite"])
      expect(skipped(f.audits)).toEqual([])
    }
    const f = inviteFixture(PERM)
    await userForIdentity(f.c as any, { provider: "apple", subject: "apple-sub", email: USERS.u_leaving, emailVerified: true, emailAuthoritative: true, privateRelay: false } as any)
    expect(f.revoked.sort()).toEqual(["c_app", "c_session", "c_suite"])
    expect(skipped(f.audits)).toEqual([])
    // A QA session on a business that is not permanent keeps the normal behaviour too.
    const g = inviteFixture("ten_run")
    await redeemInvitationCode(g.c, "SDR-ABCD-EFGH", "u_leaving", qaOwner)
    expect(g.revoked.sort()).toEqual(["c_app", "c_session", "c_suite"])
  })
})

describe("disconnecting one AI connection by a QA session (revokeConnection)", () => {
  const PERM = "ten_01M8H7213HZ8F8QN21A9WFA61M"
  function one(tenantId: string, cl: any) {
    const audits: any[] = []
    const revoked: string[] = []
    const services: Record<string, any> = {
    // Invitation acceptance by an existing member runs under the per-business owner lock (an advisory lock on a pg transaction): a stub connection that grants it.
    [ContainerRegistrationKeys.PG_CONNECTION]: { raw: async () => ({ rows: [] }), transaction: async (fn: any) => fn({ raw: async () => ({ rows: [] }) }) },
      [TENANT_MODULE]: {
        listTenants: async (f: any) => TENANTS.filter((t) => ([] as string[]).concat(f.id).includes(t.id)),
        listTenantMembers: async () => [{ id: `m_${cl.id}`, tenant_id: tenantId, actor_type: "api_client", actor_id: cl.id }],
        listApiClients: async () => [cl],
        updateApiClients: async (u: any) => { revoked.push(u.id); return u },
        deleteTenantMembers: async () => undefined,
      },
      [Modules.USER]: { listUsers: async (f: any) => ([] as string[]).concat(f.id).map((id) => ({ id, email: USERS[id] })).filter((u) => u.email) },
      [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (a: any) => { audits.push(a); return a } },
    }
    return { c: { resolve: (k: string) => services[k] ?? new Proxy({}, { get: () => async () => [] }) }, audits, revoked }
  }
  const app = { id: "c_app", kind: "ai_assistant", status: "active", created_by: "u_other", scopes: {} }
  const suite = { id: "c_suite", kind: "ai_assistant", status: "active", created_by: "u_suite", scopes: {} }
  const mine = { id: "c_session", kind: "ai_assistant", status: "active", created_by: "u_qa", scopes: { issued_in_qa_session: qaSessionTag("sess_1") } }
  const actor = (tenantId: string, extra: any = {}) => ({ type: "user", id: "u_qa", scopes: "*", platformAdmin: false, memberships: { [tenantId]: "owner" }, ...extra }) as any

  it("on a permanent business, a QA session cannot disconnect a connection it did not issue (refused and audited)", async () => {
    const f = one(PERM, app)
    await expect(revokeConnection(f.c, actor(PERM, { qaSession: true, qaSessionId: "sess_1" }), PERM, "c_app")).rejects.toMatchObject({ details: { reason: "permanent_qa_business" } })
    expect(f.revoked).toEqual([])
    expect(refusals(f.audits).map((a) => a.input_redacted.action)).toEqual(["api_client.revoke"])
  })

  it("a QA session may disconnect suite-issued or same-session connections; real owners, admins and other businesses are unchanged", async () => {
    for (const [tenantId, cl, a] of [
      [PERM, suite, actor(PERM, { qaSession: true, qaSessionId: "sess_1" })],
      [PERM, mine, actor(PERM, { qaSession: true, qaSessionId: "sess_1" })],
      [PERM, app, actor(PERM)],
      [PERM, app, actor(PERM, { qaSession: true, platformAdmin: true })],
      ["ten_run", app, actor("ten_run", { qaSession: true, qaSessionId: "sess_1" })],
    ] as const) {
      const f = one(tenantId, cl)
      await expect(revokeConnection(f.c, a, tenantId, cl.id)).resolves.toEqual({ id: cl.id, status: "revoked" })
      expect(f.revoked).toEqual([cl.id])
      expect(refusals(f.audits)).toEqual([])
    }
  })
})
