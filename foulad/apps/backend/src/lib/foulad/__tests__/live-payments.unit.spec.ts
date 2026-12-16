import { TENANT_MODULE } from "../../../modules/tenant"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { auditLiveAccountChange, assertLiveAmountWithinCap, assertLiveModeAllowed, auditLiveSession, liveBusinessAllowed, liveCapMinor, providersFor, withLiveModes } from "../live-payments"
import { adminDisableAccount, adminEnableLiveAccount, createAccount, setEnabled } from "../merchant-payments"
import { catalog } from "../payment-providers"

/** D18 controlled live payments: allowlist, per-transaction cap (fail closed), sandbox and test businesses. */
const TENANTS: Record<string, any> = {
  t_store: { id: "t_store", handle: "foulad-store", settings: {} },
  t_other: { id: "t_other", handle: "other-shop", settings: {} },
  t_test: { id: "t_test", handle: "qa-shop", settings: {} },
}
const audits: any[] = []
const container = () => {
  const services: Record<string, any> = {
    [TENANT_MODULE]: { retrieveTenant: async (id: string) => TENANTS[id] },
    [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (r: any) => { audits.push(r) } },
    [MERCHANT_PAYMENTS_MODULE]: { listMerchantPaymentAccounts: async () => [] },
  }
  return { resolve: (k: string) => services[k] }
}
const reason = (p: Promise<unknown> | (() => unknown)) =>
  (typeof p === "function" ? Promise.resolve().then(p) : p).then(() => null, (e: any) => e.details?.reason ?? e.message)
const ENV = ["SEDRA_LIVE_PAYMENTS_ENABLED", "SEDRA_LIVE_PAYMENTS_BUSINESSES", "SEDRA_LIVE_PAYMENT_MAX"]
const saved: Record<string, string | undefined> = {}
beforeEach(() => { audits.length = 0; for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k] } })
afterEach(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } })
const on = (businesses = "t_store", max?: string) => {
  process.env.SEDRA_LIVE_PAYMENTS_ENABLED = "1"
  process.env.SEDRA_LIVE_PAYMENTS_BUSINESSES = businesses
  if (max !== undefined) process.env.SEDRA_LIVE_PAYMENT_MAX = max
}

describe("live allowlist", () => {
  it("is off by default: nothing is allowed", () => {
    expect(liveBusinessAllowed(TENANTS.t_store)).toBe(false)
  })
  it("the switch alone, with an empty or missing list, allows no business", () => {
    process.env.SEDRA_LIVE_PAYMENTS_ENABLED = "1"
    expect(liveBusinessAllowed(TENANTS.t_store)).toBe(false)
    process.env.SEDRA_LIVE_PAYMENTS_BUSINESSES = " , "
    expect(liveBusinessAllowed(TENANTS.t_store)).toBe(false)
  })
  it("the list alone, without the switch, allows nothing", () => {
    process.env.SEDRA_LIVE_PAYMENTS_BUSINESSES = "foulad-store"
    expect(liveBusinessAllowed(TENANTS.t_store)).toBe(false)
  })
  it("allows a listed tenant id (case and spaces ignored) and no one else", () => {
    on(" T_Store , t_x")
    expect(liveBusinessAllowed(TENANTS.t_store)).toBe(true)
    expect(liveBusinessAllowed({ id: "t_x", handle: "z" })).toBe(true)
    expect(liveBusinessAllowed(TENANTS.t_other)).toBe(false)
  })
  it("P2: a handle no longer matches (a released handle could be taken by another business)", async () => {
    on("foulad-store")
    expect(liveBusinessAllowed(TENANTS.t_store)).toBe(false)
    expect(liveBusinessAllowed({ id: "t_new_owner", handle: "foulad-store" })).toBe(false)
    expect(await reason(assertLiveModeAllowed(container(), "t_store", "live"))).toBe("live_payments_not_authorized")
  })
  it("assertLiveModeAllowed: sandbox always passes; live passes for the listed business only, with the existing reason otherwise", async () => {
    expect(await reason(assertLiveModeAllowed(container(), "t_other", "sandbox"))).toBeNull()
    expect(await reason(assertLiveModeAllowed(container(), "t_store", "live"))).toBe("live_payments_not_authorized")
    on()
    expect(await reason(assertLiveModeAllowed(container(), "t_store", "live"))).toBeNull()
    expect(await reason(assertLiveModeAllowed(container(), "t_other", "live"))).toBe("live_payments_not_authorized")
  })
  it("a test business is never live, even when listed", async () => {
    on("t_test,t_store")
    expect(await reason(assertLiveModeAllowed(container(), "t_test", "live"))).toBe("test_business_sandbox_only")
    expect(liveBusinessAllowed(TENANTS.t_test)).toBe(true) // the list alone is not enough; the test-business check runs first
  })
  it("createAccount keeps refusing live unless allowlisted; sandbox is not gated", async () => {
    const body = { provider: "tap", mode: "live" as const, config: {} }
    expect(await reason(createAccount(container(), "t_store", "u", body))).toBe("live_payments_not_authorized")
    on("t_other")
    expect(await reason(createAccount(container(), "t_store", "u", body))).toBe("live_payments_not_authorized")
    expect(await reason(createAccount(container(), "t_test", "u", { ...body, provider: "tap" }))).toBe("test_business_sandbox_only")
  })
})

describe("live amount cap", () => {
  it("fails closed when the cap is unset, empty, zero or malformed", async () => {
    for (const v of [undefined, "", "0", "0.000", "-1", "abc", "1,000", "1e3"]) {
      expect(await reason(() => assertLiveAmountWithinCap(0.1, "bhd", { SEDRA_LIVE_PAYMENT_MAX: v }))).toBe("live_cap_not_configured")
    }
  })
  it("BHD 3-decimal amounts: 0.100 and exactly 1.000 pass; 1.001 and 1.0005 are over the cap of 1.000", async () => {
    const env = { SEDRA_LIVE_PAYMENT_MAX: "1.000" }
    expect(assertLiveAmountWithinCap(0.1, "bhd", env)).toBe("1.000")
    expect(assertLiveAmountWithinCap(1, "bhd", env)).toBe("1.000")
    expect(assertLiveAmountWithinCap(0.999, "BHD", env)).toBe("1.000")
    expect(await reason(() => assertLiveAmountWithinCap(1.001, "bhd", env))).toBe("live_amount_over_cap")
    expect(await reason(() => assertLiveAmountWithinCap(1.0005, "bhd", env))).toBe("live_amount_over_cap")
  })
  it("the cap helper is currency aware (minor units per currency), even though live is BHD only", async () => {
    expect(liveCapMinor("bhd", "1.000")).toBe(1000n)
    expect(liveCapMinor("usd", "1.000")).toBe(100n) // 2 decimals
    expect(liveCapMinor("jpy", "500")).toBe(500n) // 0 decimals
  })
  it("P1: any currency other than BHD is refused, whatever the cap", async () => {
    for (const cur of ["usd", "SAR", "kwd", "jpy"]) {
      expect(await reason(() => assertLiveAmountWithinCap(0.1, cur, { SEDRA_LIVE_PAYMENT_MAX: "1000" }))).toBe("live_currency_not_supported")
    }
    expect(assertLiveAmountWithinCap(0.1, "BHD", { SEDRA_LIVE_PAYMENT_MAX: "1000" })).toBe("1000")
  })
  it("a non-finite amount is refused", async () => {
    expect(await reason(() => assertLiveAmountWithinCap(NaN, "bhd", { SEDRA_LIVE_PAYMENT_MAX: "1.000" }))).toBe("live_amount_over_cap")
  })
})

describe("live session audit", () => {
  it("writes business, amount, currency, gateway and cap", async () => {
    await auditLiveSession(container(), "t_store", { gateway: "tap", amount: 0.1, currency: "BHD", cap: "1.000", session_id: "payses_1" })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ tenant_id: "t_store", capability: "payments.live_session.create", action_class: "sensitive" })
    expect(audits[0].input_redacted).toEqual({ tenant_id: "t_store", gateway: "tap", amount: 0.1, currency_code: "bhd", cap: "1.000", session_id: "payses_1" })
  })
})

describe("provider catalog modes", () => {
  it("lists live only for an allowlisted business; no tenant or another business has no live", () => {
    on()
    const live = (t: any) => withLiveModes(catalog(), t).filter((p) => p.modes.includes("live" as any)).length
    expect(live(TENANTS.t_store)).toBeGreaterThan(0)
    expect(live(TENANTS.t_other)).toBe(0)
    expect(live(null)).toBe(0)
    expect(withLiveModes(catalog(), TENANTS.t_other).every((p) => p.modes.every((m) => m !== "live"))).toBe(true)
  })
  it("with the switch off nobody gets live; sandbox modes are kept", () => {
    delete process.env.SEDRA_LIVE_PAYMENTS_ENABLED
    process.env.SEDRA_LIVE_PAYMENTS_BUSINESSES = "t_store"
    const out = withLiveModes(catalog(), TENANTS.t_store)
    expect(out.some((p) => p.modes.includes("live" as any))).toBe(false)
    expect(out.some((p) => p.modes.includes("sandbox" as any))).toBe(true)
  })
})

describe("providersFor (route business or ?tenant= override, members only)", () => {
  const c = { resolve: () => ({ listTenants: async (f: any) => Object.values(TENANTS).filter((t: any) => (t.id === (f.id ?? f.handle) || t.handle === (f.id ?? f.handle))) }) }
  const liveCount = async (actor: any, ref: any) => (await providersFor(c, actor, ref, catalog())).filter((p) => p.modes.includes("live" as any)).length
  it("lists live for a member of an allowlisted business only", async () => {
    on()
    expect(await liveCount({ memberships: { t_store: "owner" } }, "t_store")).toBeGreaterThan(0)
    expect(await liveCount({ memberships: { t_store: "owner" } }, "foulad-store")).toBeGreaterThan(0) // handle resolves the business; the allowlist still holds its id
    expect(await liveCount({ memberships: { t_other: "owner" } }, "t_other")).toBe(0)
  })
  it("a non-member of the business, or an unknown business, never gets live", async () => {
    on()
    expect(await liveCount({ memberships: { t_other: "owner" } }, "t_store")).toBe(0)
    expect(await liveCount({ memberships: { t_store: "owner" } }, "t_missing")).toBe(0)
  })
  it("tenant-less call: a member of at least one allowlisted business sees live", async () => {
    on()
    expect(await liveCount({ memberships: { t_other: "owner", t_store: "viewer" } }, undefined)).toBeGreaterThan(0)
  })
  it("tenant-less call: a non-member of any allowlisted business does not see live", async () => {
    on()
    expect(await liveCount({ memberships: { t_other: "owner" } }, undefined)).toBe(0)
    expect(await liveCount({ memberships: {} }, undefined)).toBe(0)
  })
  it("tenant-less call: the flag off hides live even for a member of an allowlisted business", async () => {
    process.env.SEDRA_LIVE_PAYMENTS_BUSINESSES = "t_store"
    expect(await liveCount({ memberships: { t_store: "owner" } }, undefined)).toBe(0)
  })
  it("the hint does not authorize: a member of both still cannot connect or enable live for the non-allowlisted business", async () => {
    on()
    const actor = { memberships: { t_store: "owner", t_other: "owner" } }
    expect(await liveCount(actor, undefined)).toBeGreaterThan(0)
    const body = { provider: "tap", mode: "live" as const, config: {} }
    expect(await reason(createAccount(container(), "t_other", "u", body))).toBe("live_payments_not_authorized")
  })
})

describe("admin enable / disable of live accounts", () => {
  const ACC = (o: any = {}) => ({ id: "mpa_1", tenant_id: "t_store", provider: "tap", mode: "live", status: "verified", verified_at: new Date(), ...o })
  const world = (acc: any) => {
    const updates: any[] = [], events: any[] = []
    const services: Record<string, any> = {
      [TENANT_MODULE]: { retrieveTenant: async (id: string) => TENANTS[id] },
      [MERCHANT_PAYMENTS_MODULE]: {
        listMerchantPaymentAccounts: async (f: any) => (acc && (!f.id || f.id === acc.id) && (!f.tenant_id || f.tenant_id === acc.tenant_id) ? [acc] : []),
        updateMerchantPaymentAccounts: async (u: any) => { Object.assign(acc, u); updates.push(u); return acc },
        createMerchantPaymentEvents: async (e: any) => { events.push(e) },
      },
    }
    return { c: { resolve: (k: string) => services[k] }, updates, events }
  }
  it("enables a verified live account when allowlisted and the cap is set, with a live_enabled event", async () => {
    on("t_store", "1.000")
    const w = world(ACC())
    const r = await adminEnableLiveAccount(w.c, "mpa_1", "user:admin", "provider verified")
    expect(r).toMatchObject({ already_enabled: false, tenant_id: "t_store", account: { status: "enabled" } })
    expect(w.events.map((e) => e.kind)).toEqual(expect.arrayContaining(["enabled", "live_enabled"]))
  })
  it("is idempotent: an enabled account is returned unchanged with no new write", async () => {
    on("t_store", "1.000")
    const w = world(ACC({ status: "enabled" }))
    const r = await adminEnableLiveAccount(w.c, "mpa_1", "user:admin", "again")
    expect(r.already_enabled).toBe(true)
    expect(w.updates).toHaveLength(0)
  })
  it("refuses: switch/allowlist off, cap unset, unverified, sandbox account, test business, unknown id", async () => {
    expect(await reason(adminEnableLiveAccount(world(ACC()).c, "mpa_1", "a", "r"))).toBe("live_cap_not_configured")
    on("t_store")
    expect(await reason(adminEnableLiveAccount(world(ACC()).c, "mpa_1", "a", "r"))).toBe("live_cap_not_configured")
    on("t_other", "1.000")
    expect(await reason(adminEnableLiveAccount(world(ACC()).c, "mpa_1", "a", "r"))).toBe("live_payments_not_authorized")
    on("t_store", "1.000")
    expect(await reason(adminEnableLiveAccount(world(ACC({ status: "configured", verified_at: null })).c, "mpa_1", "a", "r"))).toBe("not_verified")
    expect(await reason(adminEnableLiveAccount(world(ACC({ mode: "sandbox" })).c, "mpa_1", "a", "r"))).toBe("not_live_account")
    on("t_test", "1.000")
    expect(await reason(adminEnableLiveAccount(world(ACC({ tenant_id: "t_test" })).c, "mpa_1", "a", "r"))).toBe("test_business_sandbox_only")
    expect(await reason(adminEnableLiveAccount(world(null).c, "mpa_x", "a", "r"))).toBe("Payment account not found")
  })
  it("Q1: the audit row is written before the change; if the audit write fails, no change is made (enable and disable)", async () => {
    on("t_store", "1.000")
    const failing = { resolve: (k: string) => k === AGENT_GOVERNANCE_MODULE ? { createAuditLogs: async () => { throw new Error("audit down") } } : undefined }
    const en = world(ACC())
    await expect(adminEnableLiveAccount(en.c, "mpa_1", "user:admin", "r", auditLiveAccountChange(failing, { type: "user", id: "u1" }, "enable", "mpa_1", "r"))).rejects.toThrow("audit down")
    expect(en.updates).toHaveLength(0)
    expect(en.events).toHaveLength(0)
    const dis = world(ACC({ status: "enabled" }))
    await expect(adminDisableAccount(dis.c, "mpa_1", "user:admin", "r", auditLiveAccountChange(failing, { type: "user", id: "u1" }, "disable", "mpa_1", "r"))).rejects.toThrow("audit down")
    expect(dis.updates).toHaveLength(0)
  })
  it("Q1: on success the audit row exists and precedes the update", async () => {
    on("t_store", "1.000")
    const order: string[] = []
    const w = world(ACC())
    const upd = w.c.resolve(MERCHANT_PAYMENTS_MODULE).updateMerchantPaymentAccounts
    w.c.resolve(MERCHANT_PAYMENTS_MODULE).updateMerchantPaymentAccounts = async (u: any) => { order.push("update"); return upd(u) }
    const auditC = { resolve: () => ({ createAuditLogs: async (r: any) => { order.push(`audit:${r.capability}`) } }) }
    await adminEnableLiveAccount(w.c, "mpa_1", "user:admin", "r", auditLiveAccountChange(auditC, { type: "user", id: "u1" }, "enable", "mpa_1", "r"))
    expect(order).toEqual(["audit:payments.live_account.enable", "update"])
  })
  it("a merchant (non-admin) can no longer enable a live account", async () => {
    on("t_store", "1.000")
    expect(await reason(setEnabled(world(ACC()).c, "t_store", "mpa_1", "user:owner", true))).toBe("live_enable_admin_only")
  })
  it("disable is never blocked: works with the switch off, no allowlist and no cap; idempotent", async () => {
    const w = world(ACC({ status: "enabled" }))
    const r = await adminDisableAccount(w.c, "mpa_1", "user:admin", "stop")
    expect(r).toMatchObject({ already_disabled: false, account: { status: "disabled" } })
    expect(w.events.map((e) => e.kind)).toContain("admin_disabled")
    const again = await adminDisableAccount(w.c, "mpa_1", "user:admin", "stop")
    expect(again.already_disabled).toBe(true)
  })
})
