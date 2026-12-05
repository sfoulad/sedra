/**
 * Support-led email recovery for shopper accounts (ADR 0017): the claimant's fresh proof, a platform administrator in
 * a signed-in app session (preview, then confirm), field changes, server-only revocation of the holder's sessions,
 * audit first, single use, protection of verified holders. Real route handlers, in-memory modules.
 */
import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

jest.mock("../scope", () => ({ TenantScope: {} }))
const mockActor = { platformAdmin: true }
jest.mock("../actor", () => ({ actorFromUser: jest.fn(async (_c: any, id: string) => ({ type: "user", id, scopes: "*", platformAdmin: mockActor.platformAdmin, memberships: {}, vendorScopes: {} })) }))

import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { hash12 } from "../account-recovery"
import { storeCustomerTokenGuard } from "../store-customer-metadata-guard"
import { POST as proofRoute } from "../../../api/foulad/customer/account/email-recovery/proof/route"
import { POST as recoverRoute } from "../../../api/foulad/app/admin/customers/email-recovery/route"
import { GET as methodsRoute } from "../../../api/foulad/customer/account/sign-in-methods/route"

const DEFAULT_EMAIL = "victim@gmail.com"
const EMAIL = DEFAULT_EMAIL
const SECRET = "s".repeat(32)
const now = () => Math.floor(Date.now() / 1000)

function world(o: { holderExtra?: any[]; failAudit?: boolean; failClaimantUpdate?: boolean; email?: string } = {}) {
  const EMAIL = o.email ?? DEFAULT_EMAIL
  const customers: any[] = [
    { id: "cus_holder", email: EMAIL, has_account: true, first_name: "Squat", phone: "+97333000000", metadata: { note: "kept" } },
    { id: "cus_claim", email: "sedra_google.abc@customers.sedra.invalid", has_account: true, metadata: { sedra_email_conflict: true } },
  ]
  const methods: any[] = [
    { id: "pi_h", provider: "emailpass", entity_id: EMAIL, user_metadata: {}, auth_identity_id: "ai_h", customer_id: "cus_holder" },
    // The holder's other sign-in method (a different address): kept, but its tokens are revoked.
    { id: "pi_h2", provider: "sedra_google", entity_id: "g-h2", user_metadata: { email: "squat@gmail.com", email_verified: true, email_authoritative: true }, auth_identity_id: "ai_h2", customer_id: "cus_holder" },
    { id: "pi_c", provider: "sedra_google", entity_id: "g-1", user_metadata: { email: EMAIL, email_verified: true, email_authoritative: true }, auth_identity_id: "ai_c", customer_id: "cus_claim" },
    ...(o.holderExtra ?? []),
  ]
  const appMeta: Record<string, any> = {}
  const aiOf = (id: string) => (methods.some((m) => m.auth_identity_id === id) ? { id, app_metadata: { customer_id: methods.find((m) => m.auth_identity_id === id)!.customer_id, ...(appMeta[id] ?? {}) } } : null)
  const auditLogs: any[] = []
  const sessions: any[] = [{ id: "ses_admin", user_id: "u_admin", provider: "google", created_at: new Date(), revoked_at: null }]
  const raw = async (_sql: string, args: any[]) => ({ rows: methods.filter((m) => m.customer_id === args[0]).map((m) => ({ ...m, app_metadata: aiOf(m.auth_identity_id)!.app_metadata })) })
  const ilike = (v: any, x: string) => (v && typeof v === "object" && "$ilike" in v ? String(x).toLowerCase() === String(v.$ilike).replace(/\\([\\%_])/g, "$1").toLowerCase() : x === v)
  const customerSvc = {
    listCustomers: async (f: any) => customers.filter((c) => Object.entries(f).every(([k, v]) => ilike(v, c[k]))),
    updateCustomers: jest.fn(async (id: string, u: any) => {
      if (o.failClaimantUpdate && id === "cus_claim") throw new Error("database is unhappy")
      return Object.assign(customers.find((c) => c.id === id), u)
    }),
  }
  const auth = {
    listAuthIdentities: async (f: any) => [aiOf(f.id)].filter(Boolean),
    updateAuthIdentities: jest.fn(async (u: any) => { appMeta[u.id] = { ...(appMeta[u.id] ?? {}), ...u.app_metadata } }),
    deleteAuthIdentities: jest.fn(async (ids: string[]) => { for (const id of ids) for (let i = methods.length - 1; i >= 0; i--) if (methods[i].auth_identity_id === id) methods.splice(i, 1) }),
    deleteProviderIdentities: jest.fn(async (ids: string[]) => { for (const id of ids) methods.splice(methods.findIndex((m) => m.id === id), 1) }),
  }
  const container = {
    resolve: (k: string) => ({
      [Modules.CUSTOMER]: customerSvc, [Modules.AUTH]: auth, [ContainerRegistrationKeys.PG_CONNECTION]: { raw },
      [ContainerRegistrationKeys.CONFIG_MODULE]: { projectConfig: { http: { jwtSecret: SECRET } } },
      [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (r: any) => { if (r.capability === "platform.admin_access") return r /* route-level access audit, covered in tenant-isolation-p0 */; if (o.failAudit) throw new Error("audit down"); auditLogs.push(r); return r } },
      [APP_ACCESS_MODULE]: { listAppSessions: async (f: any) => sessions.filter((s) => s.id === f.id) },
      logger: { info: jest.fn(), error: jest.fn() },
    } as any)[k],
  }
  return { container, customers, methods, auditLogs, auth, customerSvc }
}

let seq = 0
async function call(handler: any, container: any, body: any, headers: Record<string, string>, auth_context?: any) {
  const req: any = { scope: container, body, headers: { "x-forwarded-for": `10.9.${++seq % 250}.1`, ...headers }, path: `/r/${seq}`, params: {}, query: {}, socket: {}, auth_context }
  const res: any = { statusCode: 200, setHeader() {}, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this } }
  await handler(req, res)
  return res
}
const customerToken = (customerId: string, provider: string, authIdentity: string, authTime: number | undefined = now()) =>
  `Bearer ${jwt.sign({ actor_id: customerId, actor_type: "customer", auth_identity_id: authIdentity, auth_provider: provider, ...(authTime !== undefined ? { auth_time: authTime } : {}) }, SECRET)}`
const adminToken = () => `Bearer ${jwt.sign({ sub: "u_admin", sid: "ses_admin", typ: "foulad_app" }, process.env.APP_JWT_SECRET!, { algorithm: "HS256", issuer: "foulad-os", audience: "foulad-app", expiresIn: 60 })}`
const claimantProof = (w: ReturnType<typeof world>, authTime = now()) =>
  call(proofRoute, w.container, {}, { authorization: customerToken("cus_claim", "sedra_google", "ai_c", authTime) }, { actor_type: "customer", actor_id: "cus_claim", auth_identity_id: "ai_c" })
const recover = (w: ReturnType<typeof world>, proof_code: string, confirm?: boolean) =>
  call(recoverRoute, w.container, { proof_code, reason: "Customer proved the address by Google sign-in", ...(confirm === undefined ? {} : { confirm }) }, { authorization: adminToken() })

const saved = { ...process.env }
beforeAll(() => { process.env.APP_JWT_SECRET = "a".repeat(64); process.env.NODE_ENV = "test" })
afterAll(() => { process.env = saved })
beforeEach(() => { mockActor.platformAdmin = true })

describe("support-led email recovery", () => {
  it("previews first (method kinds only, no personal data, code still valid), then recovers on confirm", async () => {
    const w = world()
    const proof = await claimantProof(w)
    expect(proof.body.proof_code).toMatch(/^sdr_rcv_/)
    const preview = await recover(w, proof.body.proof_code)
    expect(preview.statusCode).toBe(200)
    expect(preview.body).toEqual(expect.objectContaining({ preview: true, holder_methods: ["emailpass", "google"], claimant_methods: ["google"], methods_to_remove: ["emailpass"], sessions_to_revoke: true }))
    expect(JSON.stringify(preview.body)).not.toMatch(/victim@|squat@|cus_holder|cus_claim/)
    expect(w.customers[1].email).toMatch(/\.invalid$/)
    expect(w.auditLogs.map((a) => a.capability)).toEqual(["customer.email_recovery.proof"])
    const done = await recover(w, proof.body.proof_code, true)
    expect(done.statusCode).toBe(200)
    expect(done.body).toMatchObject({ claimant: hash12("cus_claim"), holder: hash12("cus_holder"), methods_removed: 1, sessions_revoked: true })
  })
  it("moves the address; the holder keeps everything else and its other method; its old tokens are refused everywhere; audited", async () => {
    const w = world()
    const oldEmailpass = customerToken("cus_holder", "emailpass", "ai_h", undefined)
    const oldGoogle = customerToken("cus_holder", "sedra_google", "ai_h2", now() - 60)
    const proof = await claimantProof(w)
    expect((await recover(w, proof.body.proof_code, true)).statusCode).toBe(200)
    const [holder, claimant] = w.customers
    expect(claimant.email).toBe(EMAIL)
    expect(claimant.metadata).not.toHaveProperty("sedra_email_conflict")
    expect(holder).toMatchObject({ email: expect.stringMatching(/^recovered\.[0-9a-f]{16}@customers\.sedra\.invalid$/), first_name: "Squat", phone: "+97333000000", has_account: true })
    expect(holder.metadata).toMatchObject({ note: "kept", sedra_account_notice: { kind: "email_recovered" } })
    // The revocation marker is server-only (auth identity app_metadata), never in customer metadata.
    expect(holder.metadata).not.toHaveProperty("sedra_tokens_valid_after")
    expect(w.methods.map((m) => m.id).sort()).toEqual(["pi_c", "pi_h2"])
    for (const token of [oldEmailpass, oldGoogle]) {
      const r = await call(methodsRoute, w.container, undefined, { authorization: token }, { actor_type: "customer", actor_id: "cus_holder" })
      expect([r.statusCode, r.body.error.details]).toEqual([401, { reason: "session_revoked" }])
    }
    // Stock /store/customers/me routes refuse the old token too.
    const res: any = { statusCode: 200, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this } }
    const next = jest.fn()
    await storeCustomerTokenGuard({ headers: { authorization: oldGoogle }, scope: w.container } as any, res, next)
    expect([res.statusCode, next.mock.calls.length]).toEqual([401, 0])
    // A NEW sign-in with the remaining method (auth_time after the revocation) works.
    const fresh = customerToken("cus_holder", "sedra_google", "ai_h2", now() + 2)
    expect((await call(methodsRoute, w.container, undefined, { authorization: fresh }, { actor_type: "customer", actor_id: "cus_holder" })).statusCode).toBe(200)
    // Audit: the proof (claimant) and the recovery (admin), payloads with hashed ids and no email.
    expect(w.auditLogs.map((a) => [a.capability, a.actor_type, a.status])).toEqual([["customer.email_recovery.proof", "customer", "success"], ["admin.customers.email_recovery", "user", "success"]])
    expect(w.auditLogs[1]).toMatchObject({ actor_id: "u_admin", action_class: "sensitive", input_redacted: { reason: "Customer proved the address by Google sign-in", proof_method: "sedra_google" } })
    expect(JSON.stringify(w.auditLogs.map((a) => [a.input_redacted, a.result_summary]))).not.toMatch(/victim@|squat@|cus_holder|cus_claim/)
  })
  it("the proof code works once, even with two confirmations at the same time", async () => {
    const w = world()
    const proof = await claimantProof(w)
    const [a, b] = await Promise.all([recover(w, proof.body.proof_code, true), recover(w, proof.body.proof_code, true)])
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 403])
    const again = await recover(w, proof.body.proof_code, true)
    expect([again.statusCode, again.body.error.details]).toEqual([403, { reason: "proof_required" }])
  })
  it("fails closed when the audit cannot be written: nothing changes and the code stays usable", async () => {
    const w = world()
    const proof = await claimantProof(w)
    const v = world({ failAudit: true })
    ;(v as any).container = { resolve: (k: string) => (k === AGENT_GOVERNANCE_MODULE ? { createAuditLogs: async () => { throw new Error("audit down") } } : w.container.resolve(k)) }
    const r = await recover(v as any, proof.body.proof_code, true)
    expect([r.statusCode, r.body.error.details]).toEqual([503, { reason: "audit_unavailable" }])
    expect(w.customers.map((c) => c.email)).toEqual([EMAIL, "sedra_google.abc@customers.sedra.invalid"])
    expect(w.methods).toHaveLength(3)
    expect((await recover(w, proof.body.proof_code, true)).statusCode).toBe(200)
  })
  it("a failed claimant update puts the holder's address back and leaves its methods and sessions intact", async () => {
    const w = world({ failClaimantUpdate: true })
    const proof = await claimantProof(w)
    const r = await recover(w, proof.body.proof_code, true)
    expect(r.statusCode).toBe(500)
    expect(w.customers[0].email).toBe(EMAIL)
    expect(w.methods).toHaveLength(3)
    expect(w.auth.updateAuthIdentities).not.toHaveBeenCalled()
    expect(w.auditLogs.map((a) => a.status)).toEqual(["success", "success", "failed"])
  })
})

describe("recovery is refused", () => {
  it("without fresh proof: an unknown code changes nothing (an admin cannot skip the proof)", async () => {
    const w = world()
    const r = await recover(w, "sdr_rcv_" + "x".repeat(24), true)
    expect([r.statusCode, r.body.error.details]).toEqual([403, { reason: "proof_required" }])
    expect(w.customers[1].email).toMatch(/\.invalid$/)
  })
  it("for a sign-in older than 10 minutes, or a password session", async () => {
    const w = world()
    const stale = await claimantProof(w, now() - 11 * 60)
    expect([stale.statusCode, stale.body.error.details.reason]).toEqual([403, "recent_auth_required"])
    w.methods.push({ id: "pi_c2", provider: "emailpass", entity_id: EMAIL, user_metadata: {}, auth_identity_id: "ai_c2", customer_id: "cus_claim" })
    const pw = await call(proofRoute, w.container, {}, { authorization: customerToken("cus_claim", "emailpass", "ai_c2") }, { actor_type: "customer", actor_id: "cus_claim", auth_identity_id: "ai_c2" })
    expect([pw.statusCode, pw.body.error.details]).toEqual([403, { reason: "proof_method_required" }])
  })
  it("when the holder proved the address since the proof was made (re-checked at recovery)", async () => {
    const w = world()
    const proof = await claimantProof(w)
    w.methods.push({ id: "pi_h3", provider: "sedra_email", entity_id: EMAIL, user_metadata: {}, auth_identity_id: "ai_h3", customer_id: "cus_holder" })
    const r = await recover(w, proof.body.proof_code, true)
    expect([r.statusCode, r.body.error.details]).toEqual([409, { reason: "nothing_to_recover" }])
    expect(w.customers[1].email).toMatch(/\.invalid$/)
  })
  it("when the holder's email changed since the proof was made (re-checked at recovery)", async () => {
    const w = world()
    const proof = await claimantProof(w)
    w.customers[0].email = "someone-else@outlook.com"
    const r = await recover(w, proof.body.proof_code, true)
    expect([r.statusCode, r.body.error.details]).toEqual([409, { reason: "nothing_to_recover" }])
    expect(w.customers[1].email).toMatch(/\.invalid$/)
  })
  it("for a holder with a Google method for the address stored WITHOUT email_verified (missing means protected)", async () => {
    const WS = "victim@shop.bh"
    const w = world({ email: WS, holderExtra: [{ id: "pi_old", provider: "sedra_google", entity_id: "g-old", user_metadata: { email: WS }, auth_identity_id: "ai_old", customer_id: "cus_holder" }] })
    const r = await claimantProof(w)
    expect([r.statusCode, r.body.error.details]).toEqual([409, { reason: "holder_verified" }])
  })
  it("removes a holder Google method for the address only when it is EXPLICITLY unverified", async () => {
    const w = world({ holderExtra: [{ id: "pi_unv", provider: "sedra_google", entity_id: "g-unv", user_metadata: { email: EMAIL, email_verified: false }, auth_identity_id: "ai_unv", customer_id: "cus_holder" }] })
    const proof = await claimantProof(w)
    const preview = await recover(w, proof.body.proof_code)
    expect(preview.body.methods_to_remove).toEqual(["emailpass", "google"])
  })
  it("in production without REDIS_URL (in-memory cache and locking), recovery answers 503", async () => {
    const w = world()
    const prev = { NODE_ENV: process.env.NODE_ENV, REDIS_URL: process.env.REDIS_URL }
    process.env.NODE_ENV = "production"; delete process.env.REDIS_URL
    try {
      const r = await claimantProof(w)
      expect([r.statusCode, r.body.error.details]).toEqual([503, { reason: "store_unavailable" }])
    } finally { process.env.NODE_ENV = prev.NODE_ENV; if (prev.REDIS_URL !== undefined) process.env.REDIS_URL = prev.REDIS_URL }
  })
  it("for a holder with a VERIFIED Google method for the address stored before email_authoritative (Workspace), or a phone", async () => {
    const WS = "victim@shop.bh"
    for (const extra of [
      { id: "pi_ws", provider: "sedra_google", entity_id: "g-ws", user_metadata: { email: WS, email_verified: true }, auth_identity_id: "ai_ws", customer_id: "cus_holder" },
      { id: "pi_ph", provider: "sedra_phone", entity_id: "fb-1", user_metadata: {}, auth_identity_id: "ai_ph", customer_id: "cus_holder" },
    ]) {
      const w = world({ holderExtra: [extra], email: WS })
      const r = await claimantProof(w)
      expect([extra.provider, r.statusCode, r.body.error.details]).toEqual([extra.provider, 409, { reason: "holder_verified" }])
    }
  })
  it("for non-admins (403), API credentials and shopper tokens (401)", async () => {
    const w = world()
    const proof = await claimantProof(w)
    mockActor.platformAdmin = false
    expect((await recover(w, proof.body.proof_code, true)).statusCode).toBe(403)
    mockActor.platformAdmin = true
    for (const authorization of ["Bearer sdr_live_" + "z".repeat(40), customerToken("cus_claim", "sedra_google", "ai_c")]) {
      const r = await call(recoverRoute, w.container, { proof_code: proof.body.proof_code, reason: "credential attempt", confirm: true }, { authorization })
      expect(r.statusCode).toBe(401)
    }
    expect(w.customers[1].email).toMatch(/\.invalid$/)
  })
  it("when nothing is contested", async () => {
    const w = world()
    w.methods.push({ id: "pi_h4", provider: "sedra_email", entity_id: EMAIL, user_metadata: {}, auth_identity_id: "ai_h4", customer_id: "cus_holder" })
    const r = await claimantProof(w)
    expect([r.statusCode, r.body.error.details]).toEqual([409, { reason: "nothing_to_recover" }])
  })
})
