/**
 * Phone verification is never offered to an app build that cannot do it (Sedra Apple Build 18 contract, 2026-12-03): Sedra
 * iOS Builds 15 to 17 send no client headers and enable a Send Code button that cannot work whenever /me/phone lists a
 * provider. Build 18 sends X-Sedra-Client: ios and X-Sedra-App-Build: 18. The iOS reCAPTCHA key is served, not compiled in.
 */
jest.mock("../../../api/foulad/app/_route", () => ({
  appRoute: (_o: any, fn: any) => (req: any) => fn(req, {}, { actor: { id: "user_1" } }, {}),
}))
jest.mock("../onboarding/phone", () => ({
  ...jest.requireActual("../onboarding/phone"),
  activePhone: async () => null,
  phoneHistory: async () => [],
  phoneProviderStatus: () => ({ providers: ["sedra"], production: true, test_only: false }),
}))
// Core can verify real numbers here (providers lists "sedra"), so the policy's phone requirement applies as configured.
jest.mock("../onboarding/policy", () => ({
  getPolicy: async () => ({ phone_requirement: "onboarding_only" }),
  phoneRequiredToCreate: (p: any) => p.phone_requirement !== "off",
  phoneRequiredForMerchantAccess: (p: any) => p.phone_requirement === "enforced",
}))

import { appClientOf, clientSupportsPhoneOtp } from "../app-client"
import { GET } from "../../../api/foulad/app/me/phone/route"
import { phoneConfig } from "../shopper-phone/flow"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { PHONE_SMS_DEFAULTS } from "../shopper-phone/settings"

const B18 = { "x-sedra-client": "ios", "x-sedra-app-build": "18" }

describe("app client capability headers", () => {
  it("no headers or an iOS build before 18 cannot verify a phone; Build 18 and later can", () => {
    expect(clientSupportsPhoneOtp({})).toBe(false)
    expect(clientSupportsPhoneOtp({ "x-sedra-client": "ios" })).toBe(false)
    expect(clientSupportsPhoneOtp({ "x-sedra-client": "ios", "x-sedra-app-build": "17" })).toBe(false)
    expect(clientSupportsPhoneOtp({ "x-sedra-client": "ios", "x-sedra-app-build": "18abc" })).toBe(false)
    expect(clientSupportsPhoneOtp(B18)).toBe(true)
    expect(clientSupportsPhoneOtp({ "x-sedra-client": "IOS", "x-sedra-app-build": "21" })).toBe(true)
    expect(appClientOf({ "x-sedra-client": ["ios", "web"], "x-sedra-app-build": "19" })).toEqual({ client: "ios", build: 19 })
  })
})

describe("GET /sedra/app/me/phone providers", () => {
  const get = (headers: any) => (GET as any)({ scope: {}, headers, query: {} })
  it("is empty for Builds 15 to 17 (no headers) even when Core can send codes, and listed for Build 18", async () => {
    expect((await get({})).providers).toEqual([])
    expect((await get({ "x-sedra-client": "ios", "x-sedra-app-build": "17" })).providers).toEqual([])
    expect((await get(B18)).providers).toEqual(["sedra"])
  })
  it("leaves what requires a phone unchanged (routing is the policy's, not the client's)", async () => {
    expect((await get({})).required).toEqual({ create_business: true, merchant_access: false })
  })
})

describe("phone config", () => {
  const container = () => {
    const rows = [{ id: "oset_1", key: "shopper_phone_sms", value: { value: { ...PHONE_SMS_DEFAULTS } } }]
    const onboarding = { listOnboardingSettings: async (f: any) => rows.filter((r) => !f?.key || r.key === f.key), listOnboardingSettingRevisions: async () => [] }
    return { resolve: (k: string) => { if (k === ONBOARDING_MODULE) return onboarding; if (k === "logger") return { info() {}, warn() {}, error() {} }; throw new Error(`no ${k}`) } }
  }
  it("serves the iOS reCAPTCHA site key next to the web key, and null when it is not configured", async () => {
    const env = { SEDRA_PHONE_RECAPTCHA_SITE_KEY: "web-site-key", SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY: "ios-site-key" } as any
    const cfg: any = await phoneConfig(container() as any, { country: "BH" }, env, "merchant")
    expect(cfg.recaptcha).toMatchObject({ site_key: "web-site-key", ios_site_key: "ios-site-key", action: "sendVerificationCode", assessment_action: "sedra_phone_start" })
    const none: any = await phoneConfig(container() as any, { country: "BH" }, { SEDRA_PHONE_RECAPTCHA_SITE_KEY: "web-site-key" } as any)
    expect(none.recaptcha.ios_site_key).toBeNull()
  })
})
