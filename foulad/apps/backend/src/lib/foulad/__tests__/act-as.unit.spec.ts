import { applyActAs, grantState } from "../act-as"
import { tagActAs, actAsBlocksCapability, ACT_AS_DENIED_PERMISSIONS, ACT_AS_MONEY_WORDS, ACT_AS_MONEY_WORD_ALLOWED } from "../act-as-audit"
import { listCapabilities } from "../capabilities"
import { actAsEnabled } from "../act-as"
import { audit } from "../admin-audit"
import { hasPermission, actorPermissions } from "../permissions"
import { hasRole, roleIn, vendorScopeIn, type Actor } from "../authz"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

const future = new Date(Date.now() + 600_000)
const admin = (o: Partial<Actor> = {}): Actor => ({ type: "user", id: "u_admin", scopes: "*", platformAdmin: false, platformRole: true, context: "merchant", memberships: {}, ...o })
const containerWith = (grant: any) => ({ resolve: (k: string) => (k === AGENT_GOVERNANCE_MODULE ? { listActAsGrants: async () => (grant ? [grant] : []) } : null) })
const grant = (o: any = {}) => ({ id: "aag_1", user_id: "u_admin", tenant_id: "ten_a", session_id: "aps_1", role: "manager", expires_at: future, ended_at: null, ...o })
const SID = "aps_1"
const reasonOf = async (p: Promise<any>) => p.then(() => null, (e) => e.details?.reason)

describe("act as business", () => {
  const ENV_PREV = process.env.SEDRA_ACT_AS_ENABLED
  beforeAll(() => { process.env.SEDRA_ACT_AS_ENABLED = "1" }) // off by default: these tests run with it explicitly on
  afterAll(() => { if (ENV_PREV === undefined) delete process.env.SEDRA_ACT_AS_ENABLED; else process.env.SEDRA_ACT_AS_ENABLED = ENV_PREV })
  it("states", () => {
    expect(grantState({ expires_at: future })).toBe("active")
    expect(grantState({ expires_at: new Date(Date.now() - 1) })).toBe("expired")
    expect(grantState({ expires_at: future, ended_at: new Date() })).toBe("ended")
  })

  it("no header leaves the actor unchanged; a valid grant gives manager in that business only", async () => {
    const a = admin({ vendorScopes: { ten_a: "ven_1" } })
    expect(await applyActAs(containerWith(grant()), a, {})).toBe(a)
    const acting = await applyActAs(containerWith(grant()), a, { "x-sedra-act-as": "aag_1" }, SID)
    expect(acting.memberships).toEqual({ ten_a: "manager" })
    expect(acting.actingAs).toEqual({ grantId: "aag_1", tenantId: "ten_a" })
    expect(vendorScopeIn(acting, "ten_a")).toBeNull()
    expect(roleIn(acting, "ten_b")).toBeNull()
    expect(hasRole(acting, "ten_a", "owner")).toBe(false)
    expect(acting.platformAdmin).toBe(false)
  })

  it("a grant is bound to the session it started from: another session, no session, or no session on record is act_as_invalid", async () => {
    const h = { "x-sedra-act-as": "aag_1" }
    expect(await reasonOf(applyActAs(containerWith(grant()), admin(), h, "aps_other"))).toBe("act_as_invalid")
    expect(await reasonOf(applyActAs(containerWith(grant()), admin(), h))).toBe("act_as_invalid")
    expect(await reasonOf(applyActAs(containerWith(grant()), admin(), h, null))).toBe("act_as_invalid")
    expect(await reasonOf(applyActAs(containerWith(grant({ session_id: null })), admin(), h, SID))).toBe("act_as_invalid")
    // State is reported first for the person's own grant.
    expect(await reasonOf(applyActAs(containerWith(grant({ ended_at: new Date() })), admin(), h, "aps_other"))).toBe("act_as_ended")
  })

  it("keeps a higher existing role", async () => {
    const acting = await applyActAs(containerWith(grant()), admin({ memberships: { ten_a: "owner" } }), { "x-sedra-act-as": "aag_1" }, SID)
    expect(acting.memberships.ten_a).toBe("owner")
  })

  it("refuses with a reason", async () => {
    const h = { "x-sedra-act-as": "aag_1" }
    expect(await reasonOf(applyActAs(containerWith(null), admin(), h, SID))).toBe("act_as_invalid")
    expect(await reasonOf(applyActAs(containerWith(grant({ user_id: "someone" })), admin(), h, SID))).toBe("act_as_invalid")
    expect(await reasonOf(applyActAs(containerWith(grant({ ended_at: new Date() })), admin(), h, SID))).toBe("act_as_ended")
    expect(await reasonOf(applyActAs(containerWith(grant({ expires_at: new Date(Date.now() - 1) })), admin(), h, SID))).toBe("act_as_expired")
    expect(await reasonOf(applyActAs(containerWith(grant()), admin({ platformRole: false }), h, SID))).toBe("act_as_not_platform_admin")
    expect(await reasonOf(applyActAs(containerWith(grant()), { ...admin(), type: "api_client" }, h, SID))).toBe("act_as_invalid")
  })

  it("audit rows carry the grant: merged result_summary and channel act_as", () => {
    const acting = { ...admin(), actingAs: { grantId: "aag_1", tenantId: "ten_a" } }
    expect(tagActAs(acting, { channel: "app.merchant", result_summary: { x: 1 } })).toEqual({ channel: "act_as", result_summary: { x: 1, act_as_grant: "aag_1" } })
    expect(tagActAs(acting, { channel: "app", result_summary: null }).result_summary).toEqual({ act_as_grant: "aag_1" })
    expect(tagActAs(acting, { channel: "app", result_summary: [1] }).result_summary).toEqual({ value: [1], act_as_grant: "aag_1" })
    const plain = { channel: "app", result_summary: { x: 1 } }
    expect(tagActAs(admin(), plain)).toBe(plain)
  })

  it("audit rows written outside the capability pipeline carry the grant too (merchant routes)", async () => {
    const rows: any[] = []
    const c = { resolve: (k: string) => (k === AGENT_GOVERNANCE_MODULE ? { createAuditLogs: async (r: any) => rows.push(r) } : null) }
    const acting = { ...admin(), context: "merchant" as const, actingAs: { grantId: "aag_1", tenantId: "ten_a" } }
    await audit(c, acting, "ten_a", "website.publish", "write", { a: 1 }, { ok: true })
    await audit(c, { ...admin(), context: "merchant" as const }, "ten_a", "website.publish", "write", {}, { ok: true })
    expect(rows[0]).toMatchObject({ actor_id: acting.id, tenant_id: "ten_a", channel: "act_as", result_summary: { ok: true, act_as_grant: "aag_1" } })
    expect(rows[1]).toMatchObject({ channel: "app.merchant", result_summary: { ok: true } })
    expect(rows[1].result_summary).not.toHaveProperty("act_as_grant")
  })

  it("permissions: manager defaults only, per-person overrides do not apply", () => {
    const t = { id: "ten_a", settings: { permission_overrides: { "payments.reverse": { u_admin: true }, "payments.record": { u_admin: false } } } }
    const acting: Actor = { ...admin({ memberships: { ten_a: "manager" } }), actingAs: { grantId: "aag_1", tenantId: "ten_a" } }
    expect(hasPermission(acting, t, "quotations.manage")).toBe(true)
    expect(hasPermission(acting, t, "payments.reverse")).toBe(false)
    expect(actorPermissions(acting, t)["quotations.manage"]).toMatchObject({ allowed: true, source: "role_default" })
    // Owner decision 2026-12-08: no financial permission while acting, whatever the role defaults say.
    for (const k of ACT_AS_DENIED_PERMISSIONS) {
      expect(hasPermission(acting, t, k)).toBe(false)
      expect(actorPermissions(acting, t)[k]).toMatchObject({ allowed: false, source: "act_as_restricted" })
    }
    expect(hasPermission(acting, { id: "ten_b" }, "payments.record")).toBe(false)
  })

  it("financial write capabilities are refused while acting in that business only; reads stay", () => {
    const acting: Actor = { ...admin({ memberships: { ten_a: "manager" } }), actingAs: { grantId: "aag_1", tenantId: "ten_a" } }
    for (const name of ["payments.record", "payments.confirm", "payments.refund_record", "payments.reverse", "payments.offline_methods.set", "orders.refund", "orders.create", "finance.expenses.create", "finance.bank.clear", "finance.purchases.pay", "accounting.retry_failed", "subscription.change"]) {
      expect(actAsBlocksCapability(acting, "ten_a", { name, action: "write" })).toBe(true)
    }
    expect(actAsBlocksCapability(acting, "ten_a", { name: "x.y", action: "write", permission: "invoices.issue" })).toBe(true)
    for (const name of ["payments.records.list", "finance.sales_report", "finance.erp_report", "orders.list", "subscription.get"]) {
      expect(actAsBlocksCapability(acting, "ten_a", { name, action: "read" })).toBe(false)
    }
    expect(actAsBlocksCapability(acting, "ten_a", { name: "catalog.categories.create", action: "write" })).toBe(false)
    expect(actAsBlocksCapability(acting, "ten_b", { name: "payments.record", action: "write" })).toBe(false)
    expect(actAsBlocksCapability(admin(), "ten_a", { name: "payments.record", action: "write" })).toBe(false)
  })

  it("every non-read capability that looks like a money write is blocked while acting, or allow-listed with a reason", () => {
    const acting: Actor = { ...admin({ memberships: { ten_a: "manager" } }), actingAs: { grantId: "aag_1", tenantId: "ten_a" } }
    const open = listCapabilities()
      .filter((c: any) => c.action !== "read" && ACT_AS_MONEY_WORDS.test(`${c.name} ${c.title ?? ""}`))
      .filter((c: any) => !actAsBlocksCapability(acting, "ten_a", c) && !ACT_AS_MONEY_WORD_ALLOWED[c.name])
      .map((c: any) => `${c.name} (${c.title})`)
    // Fix: add the capability to ACT_AS_FINANCIAL_EXTRA (refused while acting) or to ACT_AS_MONEY_WORD_ALLOWED with a reason.
    expect(open).toEqual([])
    for (const [name, reason] of Object.entries(ACT_AS_MONEY_WORD_ALLOWED)) expect(reason.length).toBeGreaterThan(10)
    for (const name of ["orders.customer_requests.decide", "bookings.payment.record", "marketplace.vendors.set_commission"]) {
      expect(listCapabilities().some((c: any) => c.name === name)).toBe(true)
      expect(actAsBlocksCapability(acting, "ten_a", { name, action: "write" })).toBe(true)
    }
  })

  it("off by default: only SEDRA_ACT_AS_ENABLED=1 enables; anything else is the kill switch and the header is ignored", async () => {
    expect(actAsEnabled({} as any)).toBe(false)
    expect(actAsEnabled({ SEDRA_ACT_AS_ENABLED: "" } as any)).toBe(false)
    for (const v of ["1", "true", "on", "yes"]) expect(actAsEnabled({ SEDRA_ACT_AS_ENABLED: v } as any)).toBe(true)
    for (const v of ["0", "false", "off", "no", "2", "enabled"]) expect(actAsEnabled({ SEDRA_ACT_AS_ENABLED: v } as any)).toBe(false)
    const prev = process.env.SEDRA_ACT_AS_ENABLED
    try {
      const a = admin({ memberships: {} })
      for (const v of [undefined, "0"]) {
        if (v === undefined) delete process.env.SEDRA_ACT_AS_ENABLED
        else process.env.SEDRA_ACT_AS_ENABLED = v
        // Off: an act-as header is ignored (the container is never touched) and the actor comes back unchanged.
        expect(await applyActAs({ resolve: () => { throw new Error("must not be called") } } as any, a, { "x-sedra-act-as": "aag_1" }, SID)).toBe(a)
      }
    } finally {
      if (prev === undefined) delete process.env.SEDRA_ACT_AS_ENABLED
      else process.env.SEDRA_ACT_AS_ENABLED = prev
    }
  })
})
