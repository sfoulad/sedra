/**
 * Cost hardening: atomic monthly email cap (global + per-tenant sub-cap) and fail-closed merchant phone proof limits.
 * Uses in-process fallbacks for cache and locking (no Redis), or a cache that always fails to prove fail-closed.
 */
import { _resetEmailBudgetState, refreshEmailBudget, reserveEmailBudget, tenantMonthlyEmailBudget } from "../email-budget"
import { sendEmail } from "../email"
import { FouladError } from "../errors"
import { verifyProof, registerPhoneVerifier } from "../onboarding/phone"

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
const container = (cache?: any) => ({
  resolve: (k: string) => {
    if (k === "logger") return logger
    if (k === "foulad_tenant") return { listPlatformAdmins: async () => [] }
    if (k === "cache" && cache) return cache
    throw new Error(`no ${k} in unit tests`)
  },
})
const downCache = { get: async () => { throw new Error("redis down") }, set: async () => { throw new Error("redis down") }, invalidate: async () => {} }
const env = (cap: number, extra: Record<string, string> = {}) => ({ SEDRA_EMAIL_MONTHLY_BUDGET: String(cap), ...extra })
beforeEach(() => _resetEmailBudgetState())

describe("atomic monthly email cap", () => {
  it("concurrent reservations never exceed the cap", async () => {
    const c = container()
    const base = (await refreshEmailBudget(c, env(1))).used
    const e = env(base + 7)
    const r = await Promise.allSettled(Array.from({ length: 40 }, () => reserveEmailBudget(c, e)))
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(7)
    for (const x of r.filter((x) => x.status === "rejected") as PromiseRejectedResult[]) expect(x.reason).toMatchObject({ details: { reason: "email_temporarily_unavailable" } })
    expect((await refreshEmailBudget(c, e)).used).toBe(base + 7)
  })

  it("releases a reservation when the provider fails", async () => {
    const c = container()
    const e = { NODE_ENV: "production", RESEND_API_KEY: "k", SEDRA_EMAIL_FROM: "a@b.test", SEDRA_EMAIL_PRODUCTION: "1" }
    const before = (await refreshEmailBudget(c, e)).used
    const bad = jest.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })) as any
    await expect(sendEmail(c, { to: "x@example.test", subject: "s", text: "t", tenantId: "ten_rel" }, e, bad)).rejects.toMatchObject({ details: { reason: "email_failed" } })
    expect(bad).toHaveBeenCalledTimes(1) // the provider was reached, so the reservation was really taken and released
    expect((await refreshEmailBudget(c, e)).used).toBe(before)
  })

  it("tenant sub-cap defaults to 10% of the global cap and refuses further tenant sends only", async () => {
    expect(tenantMonthlyEmailBudget(env(2500))).toBe(250)
    expect(tenantMonthlyEmailBudget(env(2500, { SEDRA_EMAIL_TENANT_MONTHLY_BUDGET: "3" }))).toBe(3)
    const c = container()
    const e = env(100000, { SEDRA_EMAIL_TENANT_MONTHLY_BUDGET: "3" })
    const r = await Promise.allSettled(Array.from({ length: 10 }, () => reserveEmailBudget(c, e, "ten_cap_a")))
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(3)
    await expect(reserveEmailBudget(c, e, "ten_cap_b")).resolves.toBeTruthy()
    await expect(reserveEmailBudget(c, e)).resolves.toBeTruthy() // unattributed sends use the global cap only
  })

  it("fails closed when the store fails", async () => {
    await expect(reserveEmailBudget(container(downCache), env(10))).rejects.toMatchObject({ code: "unavailable", details: { reason: "email_temporarily_unavailable" } })
  })
})

describe("merchant phone proof limits fail closed", () => {
  it("refuses with 503 when the cache is down", async () => {
    registerPhoneVerifier({ id: "dev", enabled: () => true, verify: async () => ({ phone_e164: "+12025550123" }) } as any)
    await expect(verifyProof(container(downCache), "dev", {}, { userId: "usr_cost" })).rejects.toMatchObject({ code: "unavailable", details: { reason: "phone_unavailable" } })
  })
  it("counts failures atomically under concurrency", async () => {
    registerPhoneVerifier({ id: "dev", enabled: () => true, verify: async () => { throw new FouladError("unauthenticated", "no") } } as any)
    const c = container()
    await Promise.allSettled(Array.from({ length: 5 }, () => verifyProof(c, "dev", {}, { userId: "usr_conc" })))
    await expect(verifyProof(c, "dev", {}, { userId: "usr_conc" })).rejects.toMatchObject({ details: { reason: "too_many_attempts" } })
  })
})
