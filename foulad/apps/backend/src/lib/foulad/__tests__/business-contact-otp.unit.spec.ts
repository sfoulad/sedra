jest.mock("../tenant-access", () => ({ tenantFor: jest.fn(async () => ({ id: "ten_1", handle: "shop" })) }))
jest.mock("../business-profile", () => ({ profileRow: jest.fn(async () => null) }))
import { CONTACT_OTP, codeHash, contactOtpEnabled, normalizeEmail, recordingEmailDelivery, startContactVerification, confirmContactVerification, contactVerificationView } from "../business-contact-otp"
import { ROUTE_COVERAGE } from "../mcp-coverage"

/**
 * Business contact OTP (unit, no database): flags, hashing, guards. Limits, concurrency, expiry, replay, isolation and
 * the HTTP path are proven on Postgres in integration-tests/http/business-contact-otp.spec.ts.
 */
const user = (extra: any = {}) => ({ type: "user" as const, id: "user_1", scopes: "*" as const, platformAdmin: false, memberships: { ten_1: "owner" as const }, ...extra })
const ENV = { SEDRA_BUSINESS_EMAIL_OTP: "1", SEDRA_BUSINESS_PHONE_OTP: "1", APP_JWT_SECRET: "s".repeat(40) }
const reason = (p: Promise<any>) => p.then(() => null, (e: any) => e?.details?.reason ?? e?.code)

describe("business contact OTP: flags and constants", () => {
  it("both channels are off unless their flag is 1", () => {
    expect(contactOtpEnabled("email", {})).toBe(false)
    expect(contactOtpEnabled("phone", {})).toBe(false)
    expect(contactOtpEnabled("email", { SEDRA_BUSINESS_EMAIL_OTP: "true" })).toBe(false)
    expect(contactOtpEnabled("email", { SEDRA_BUSINESS_EMAIL_OTP: "1" })).toBe(true)
    expect(contactOtpEnabled("phone", { SEDRA_BUSINESS_EMAIL_OTP: "1" })).toBe(false)
  })
  it("limits are bounded", () => {
    expect(CONTACT_OTP.maxAttempts).toBe(5)
    expect(CONTACT_OTP.ttlSeconds).toBeLessThanOrEqual(600)
    expect(CONTACT_OTP.codeLength).toBe(6)
  })
})

describe("business contact OTP: code hash", () => {
  it("is an HMAC bound to business, channel, address and code, and never contains the code", () => {
    const h = codeHash("ten_1", "email", "a@b.example", "123456", ENV)
    expect(h).toMatch(/^[0-9a-f]{64}$/)
    expect(h).not.toContain("123456")
    expect(codeHash("ten_1", "email", "a@b.example", "123456", ENV)).toBe(h)
    for (const other of [codeHash("ten_2", "email", "a@b.example", "123456", ENV), codeHash("ten_1", "phone", "a@b.example", "123456", ENV), codeHash("ten_1", "email", "c@b.example", "123456", ENV), codeHash("ten_1", "email", "a@b.example", "123457", ENV), codeHash("ten_1", "email", "a@b.example", "123456", { ...ENV, APP_JWT_SECRET: "t".repeat(40) })]) expect(other).not.toBe(h)
  })
  it("production without a secret fails closed", () => {
    expect(() => codeHash("t", "email", "a@b.example", "123456", { NODE_ENV: "production" } as any)).toThrow()
  })
  it("normalises email case and spaces", () => { expect(normalizeEmail("  Team@Shop.Example ")).toBe("team@shop.example") })
})

describe("business contact OTP: guards (before any database access)", () => {
  const body = {}, ctx = { ip: null, env: ENV }
  const c: any = { resolve: () => { throw new Error("no database in this spec") } }
  it("refuses when the channel flag is off", async () => {
    expect(await reason(startContactVerification(c, user() as any, "shop", "email", body, { ip: null, env: {} }))).toBe("contact_otp_disabled")
    expect(await reason(confirmContactVerification(c, user() as any, "shop", "phone", { code: "123456" }, { env: {} }))).toBe("contact_otp_disabled")
  })
  it("refuses unknown channels, AI and API clients, platform admins and Act as Business", async () => {
    expect(await reason(startContactVerification(c, user() as any, "shop", "fax", body, ctx))).toBe("unknown_channel")
    expect(await reason(startContactVerification(c, user({ type: "api_client" }) as any, "shop", "email", body, ctx))).toBe("people_only")
    expect(await reason(startContactVerification(c, user({ platformAdmin: true }) as any, "shop", "email", body, ctx))).toBe("act_as_not_allowed")
    expect(await reason(confirmContactVerification(c, user({ actingAs: { grantId: "g", tenantId: "ten_1" } }) as any, "shop", "email", { code: "123456" }, { env: ENV }))).toBe("act_as_not_allowed")
  })
  it("the read view never throws and reads as unverified without a table (flags on)", async () => {
    const v = await contactVerificationView(c, "ten_1", { SEDRA_BUSINESS_EMAIL_OTP: "1" })
    expect(v).toMatchObject({ phone_verified_at: null, email_verified_at: null, email: { verified: false, available: true }, phone: { available: false } })
  })
  it("with both flags off the read view does no database access at all", async () => {
    const touched = jest.fn(() => { throw new Error("database touched") })
    const v = await contactVerificationView({ resolve: touched }, "ten_1", {})
    expect(touched).not.toHaveBeenCalled()
    expect(v).toMatchObject({ phone_verified_at: null, email_verified_at: null, email: { verified: false, available: false }, phone: { verified: false, available: false } })
  })
})

describe("business contact OTP: delivery fake and MCP parity", () => {
  it("the recording delivery keeps what it was given", async () => {
    const f = recordingEmailDelivery()
    await f.send({}, { channel: "email", to: "a@b.example", code: "123456", locale: "en", tenantId: "ten_1" })
    expect(f.sent).toHaveLength(1)
  })
  it("confirmation and start are exempt from MCP; the read is covered by business.profile.get", () => {
    expect(ROUTE_COVERAGE["POST profile/contact-verification/[channel]/start"]).toHaveProperty("exempt")
    expect(ROUTE_COVERAGE["POST profile/contact-verification/[channel]/confirm"]).toHaveProperty("exempt")
    expect(ROUTE_COVERAGE["GET profile/contact-verification"]).toEqual({ capability: "business.profile.get" })
  })
})
