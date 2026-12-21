/**
 * App routes keep the capability error's en/ar user_message (ADR 0016 review): the checkout-settings route and the
 * shared runCap used by other app routes rebuild the FouladError with r.error.user_message.
 */
const invoke = jest.fn()
jest.mock("../../lib/foulad/pipeline", () => ({ invoke: (...a: any[]) => invoke(...a) }))
jest.mock("../../lib/foulad/capabilities", () => ({}))
jest.mock("../foulad/app/_route", () => ({ appRoute: (_o: any, h: any) => h }))
jest.mock("../../lib/foulad/onboarding/commercial-gate", () => ({ tenantsOfCart: async () => [] }))

import { FouladError, REASON_USER_MESSAGE } from "../../lib/foulad/errors"
import { CHECKOUT_AUTH_COPY } from "../../lib/foulad/checkout-policy"

const refusal = (withUserMessage: boolean) => ({
  ok: false,
  error: new FouladError("conflict", CHECKOUT_AUTH_COPY.activation_refused.en, { reason: "no_eligible_sign_in_method" }, withUserMessage ? { ...CHECKOUT_AUTH_COPY.activation_refused } : undefined).toJSON(),
})

describe("app routes keep the en/ar user_message", () => {
  beforeEach(() => invoke.mockReset())

  it("POST /sedra/app/businesses/:tenant/checkout-settings: activation refusal reaches the app in Arabic and English", async () => {
    const { POST } = require("../foulad/app/businesses/[tenant]/checkout-settings/route")
    const alias = require("../sedra/app/businesses/[tenant]/checkout-settings/route")
    expect(alias.POST).toBe(POST)
    for (const withUm of [true, false]) {
      invoke.mockResolvedValueOnce(refusal(withUm))
      const err: any = await POST({ scope: {}, params: { tenant: "shop" } }, { guest_checkout: false }, { actor: {} }).catch((e: any) => e)
      expect(err).toBeInstanceOf(FouladError)
      const j = err.toJSON()
      expect(j).toMatchObject({ code: "conflict", details: { reason: "no_eligible_sign_in_method" } })
      expect(j.user_message.ar).toBe("لا يمكنك اشتراط تسجيل دخول العملاء بعد: لا توجد طريقة دخول مؤهلة (رمز البريد أو Google أو Apple) متاحة للعملاء.")
      expect(j.user_message.en).toMatch(/can't require customers to sign in yet/)
    }
  })

  it("checkout-settings passes the capability's own user_message through (not only the per-reason default)", async () => {
    const { POST } = require("../foulad/app/businesses/[tenant]/checkout-settings/route")
    invoke.mockResolvedValueOnce({ ok: false, error: new FouladError("conflict", "x", { reason: "custom" }, { en: "Own en", ar: "رسالة خاصة" }).toJSON() })
    const err: any = await POST({ scope: {}, params: { tenant: "shop" } }, { guest_checkout: false }, { actor: {} }).catch((e: any) => e)
    expect(err.toJSON().user_message).toEqual({ en: "Own en", ar: "رسالة خاصة" })
  })

  it("runCap (shared by app routes) passes user_message through", async () => {
    const { runCap } = require("../foulad/app/_cap")
    invoke.mockResolvedValueOnce({ ok: false, error: new FouladError("forbidden", "x", { reason: "custom" }, { en: "Own en", ar: "رسالة خاصة" }).toJSON() })
    const err: any = await runCap({ scope: {}, params: { tenant: "shop" } }, { actor: {} }, "any.capability").catch((e: any) => e)
    expect(err.toJSON().user_message).toEqual({ en: "Own en", ar: "رسالة خاصة" })
  })

  it("reason messages exist for the checkout policy reasons", () => {
    for (const r of ["no_eligible_sign_in_method", "sign_in_unavailable", "contact_unverified"]) {
      expect(REASON_USER_MESSAGE[r].en.length).toBeGreaterThan(10)
      expect(REASON_USER_MESSAGE[r].ar.length).toBeGreaterThan(10)
    }
    expect(CHECKOUT_AUTH_COPY.activation_refused).toBe(REASON_USER_MESSAGE.no_eligible_sign_in_method)
  })

  it("refund refusals keep their 409 status and details.reason through runCap (refund_exceeds_remaining, refund_in_progress)", async () => {
    const { runCap } = require("../foulad/app/_cap")
    const cases: Array<[string, string]> = [["refund_exceeds_remaining", "The refund is more than what is left of the captured payment"], ["refund_in_progress", "Another refund of this payment is in progress. Try again in a moment"]]
    for (const [reason, message] of cases) {
      invoke.mockResolvedValueOnce({ ok: false, error: new FouladError("conflict", message, { reason }).toJSON() })
      const err: any = await runCap({ scope: {}, params: { tenant: "shop" } }, { actor: {} }, "orders.refund").catch((e: any) => e)
      expect(err).toBeInstanceOf(FouladError)
      expect(err.status).toBe(409)
      expect(err.toJSON()).toMatchObject({ code: "conflict", message, details: { reason } })
    }
    expect(REASON_USER_MESSAGE.refund_in_progress.en.length).toBeGreaterThan(10)
    expect(REASON_USER_MESSAGE.refund_in_progress.ar.length).toBeGreaterThan(10)
  })
})
