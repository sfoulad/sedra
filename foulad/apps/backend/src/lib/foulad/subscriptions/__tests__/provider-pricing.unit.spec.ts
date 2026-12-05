import { OfferSchema, packageView, parseOffer } from "../../commercial-catalogue"
import { priceOf, refundStatusOf } from "../../billing"
import { createAppleProvider } from "../providers/apple"
import { availableProviders } from "../providers"
import { appleEnabled, appleProductTableFromPlans, providerPriceOf, publishedProviderPrices } from "../provider-pricing"
import { tenantIdToAppAccountToken } from "../providers/account-token"

const APPLE = { currency_code: "bhd", monthly: "12.900", yearly: "129.000", product_ids: { monthly: "sedra.pro.m", yearly: "sedra.pro.y" } }
const offer = (extra: any = {}) => ({ public: true, trial_days: 14, ...extra })
const plan = (code: string, o: any, prices: any = { bhd: { monthly: "9.900", yearly: "99.000" } }) => ({ code, version: 1, name: code, prices, offer: o, entitlements: { modules: {}, features: {}, limits: {} }, classification: "commercial", status: "active" })
const proWithApple = plan("pro", offer({ provider_prices: { apple: APPLE } }))
const ON = { SEDRA_BILLING_APPLE_ENABLED: "true" }

describe("offer.provider_prices", () => {
  it("is optional and absent by default; the default price stays the Tap/web price", () => {
    expect(OfferSchema.parse({ public: true }).provider_prices).toBeUndefined()
    expect(priceOf(plan("pro", offer()), "monthly", "bhd")).toBe("9.900")
    expect(priceOf(plan("pro", offer()), "monthly", "bhd", "apple")).toBe("9.900")
    expect(priceOf(plan("pro", offer()), "monthly", "bhd", "tap")).toBe("9.900")
  })
  it("accepts an Apple price with product ids and refuses malformed ones", () => {
    expect(parseOffer(proWithApple.offer)?.provider_prices?.apple).toMatchObject({ monthly: "12.900", product_ids: { monthly: "sedra.pro.m" } })
    for (const bad of [
      { ...APPLE, monthly: "12,9" },
      { ...APPLE, product_ids: { yearly: "sedra.pro.y" } }, // a monthly price needs a monthly product id
      { currency_code: "bhd", product_ids: {} }, // no price at all
      { ...APPLE, extra: 1 },
    ]) expect(OfferSchema.safeParse(offer({ provider_prices: { apple: bad } })).success).toBe(false)
    expect(OfferSchema.safeParse(offer({ provider_prices: { tap: APPLE } })).success).toBe(false) // Tap is the default price
  })
  it("charges the provider's own price only for that provider and currency", () => {
    expect(providerPriceOf(proWithApple, "apple", "monthly", "bhd")).toBe("12.900")
    expect(providerPriceOf(proWithApple, "apple", "yearly", "bhd")).toBe("129.000")
    expect(providerPriceOf(proWithApple, "apple", "monthly", "usd")).toBeNull()
    expect(providerPriceOf(proWithApple, "tap", "monthly", "bhd")).toBeNull()
    expect(priceOf(proWithApple, "monthly", "bhd", "apple")).toBe("12.900")
    expect(priceOf(proWithApple, "monthly", "bhd", "tap")).toBe("9.900")
    expect(priceOf(proWithApple, "monthly", "bhd")).toBe("9.900")
  })
})

describe("publication only while the provider is enabled", () => {
  it("Apple is off by default", () => {
    expect(appleEnabled({})).toBe(false)
    expect(appleEnabled({ SEDRA_BILLING_APPLE_ENABLED: "yes" })).toBe(false)
    expect(appleEnabled(ON)).toBe(true)
  })
  it("the public catalogue carries Apple prices only when Apple is enabled", () => {
    const o = parseOffer(proWithApple.offer)!
    expect(publishedProviderPrices(o, "bhd", {})).toBeNull()
    expect(publishedProviderPrices(o, "bhd", ON)).toEqual({ apple: { currency_code: "bhd", monthly: "12.900", yearly: "129.000", product_ids: { monthly: "sedra.pro.m", yearly: "sedra.pro.y" } } })
    expect(publishedProviderPrices(parseOffer(offer())!, "bhd", ON)).toBeNull()
    const view = (env: any) => { const saved = process.env.SEDRA_BILLING_APPLE_ENABLED; if (env) process.env.SEDRA_BILLING_APPLE_ENABLED = "true"; else delete process.env.SEDRA_BILLING_APPLE_ENABLED; try { return packageView(proWithApple, o, "bhd") } finally { if (saved === undefined) delete process.env.SEDRA_BILLING_APPLE_ENABLED; else process.env.SEDRA_BILLING_APPLE_ENABLED = saved } }
    expect(view(false)).not.toHaveProperty("provider_prices")
    expect(view(false).prices).toEqual({ monthly: "9.900", yearly: "99.000" })
    expect(view(true).provider_prices).toMatchObject({ apple: { monthly: "12.900" } })
    expect(view(true).prices).toEqual({ monthly: "9.900", yearly: "99.000" })
  })
  it("available_providers lists Apple only when enabled, each provider with its own prices", () => {
    expect(availableProviders().map((p) => p.id)).toEqual(["tap", "sandbox", "manual"])
    process.env.SEDRA_BILLING_APPLE_ENABLED = "true"
    try {
      const list = availableProviders({ tap: { pro: { monthly: "9.900" } }, apple: { pro: { monthly: "12.900" } } })
      expect(list.map((p) => p.id)).toEqual(["tap", "apple", "sandbox", "manual"])
      expect(list.find((p) => p.id === "apple")).toMatchObject({ invoicing: "provider", live: false, prices: { pro: { monthly: "12.900" } } })
      expect(list.find((p) => p.id === "tap")).toMatchObject({ prices: { pro: { monthly: "9.900" } } })
      expect(list.find((p) => p.id === "sandbox")).not.toHaveProperty("prices")
    } finally { delete process.env.SEDRA_BILLING_APPLE_ENABLED }
  })
})

describe("the Apple adapter maps product ids from the configuration", () => {
  const plans = [proWithApple, plan("growth", offer({ provider_prices: { apple: { currency_code: "bhd", monthly: "29.900", product_ids: { monthly: "sedra.growth.m" } } } })), plan("start", offer(), { bhd: { monthly: "0.000", yearly: "0.000" } })]
  const table = appleProductTableFromPlans(plans)
  it("builds the table from the catalogue, never from code", () => {
    expect(table).toEqual({ "sedra.pro.m": { plan_code: "pro", cycle: "monthly" }, "sedra.pro.y": { plan_code: "pro", cycle: "yearly" }, "sedra.growth.m": { plan_code: "growth", cycle: "monthly" } })
    expect(appleProductTableFromPlans([plan("pro", offer())])).toEqual({})
  })
  it("a product id claimed twice is dropped for both (fail closed); only the newest version of a plan counts", () => {
    const dup = plan("growth", offer({ provider_prices: { apple: { currency_code: "bhd", monthly: "29.900", product_ids: { monthly: "sedra.pro.m" } } } }))
    expect(appleProductTableFromPlans([proWithApple, dup])).toEqual({ "sedra.pro.y": { plan_code: "pro", cycle: "yearly" } })
    const v2 = { ...plan("pro", offer({ provider_prices: { apple: { currency_code: "bhd", monthly: "13.900", product_ids: { monthly: "sedra.pro.m2" } } } })), version: 2 }
    expect(appleProductTableFromPlans([proWithApple, v2])).toEqual({ "sedra.pro.m2": { plan_code: "pro", cycle: "monthly" } })
  })
  it("startPurchase and notifications use the table passed from the catalogue; an adapter with no table maps nothing", async () => {
    process.env.SEDRA_BILLING_APPLE_ENABLED = "true"
    try {
      const apple = createAppleProvider()
      const acct = { tenant_id: "ten_01HZ0000000000000000000000" }
      await expect(Promise.resolve().then(() => apple.startPurchase(acct, { code: "pro" }, "monthly", { environment: "sandbox" }))).rejects.toMatchObject({ details: { reason: "apple_product_not_configured" } })
      expect(await apple.startPurchase(acct, { code: "pro" }, "monthly", { environment: "sandbox", products: table })).toEqual({ kind: "storekit", product_id: "sedra.pro.m", app_account_token: tenantIdToAppAccountToken(acct.tenant_id), environment: "sandbox" })
      const verifier = { verifyJws: async (j: string) => JSON.parse(Buffer.from(j, "base64").toString()) } as any
      const enc = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64")
      const raw = { signedPayload: enc({ notificationType: "SUBSCRIBED", subtype: "INITIAL_PURCHASE", notificationUUID: "n1", signedDate: 1_765_357_200_000, data: { environment: "Sandbox", signedTransactionInfo: enc({ transactionId: "t1", originalTransactionId: "o1", productId: "sedra.growth.m", environment: "Sandbox" }) } }) }
      expect(await apple.normalizeEvent(raw, verifier, { products: table })).toMatchObject({ type: "purchased", plan_code: "growth", cycle: "monthly" })
      expect((await apple.normalizeEvent(raw, verifier))?.plan_code).toBeUndefined()
    } finally { delete process.env.SEDRA_BILLING_APPLE_ENABLED }
  })
  it("Apple stays disabled: purchases are refused with provider_not_enabled until it is switched on", async () => {
    const apple = createAppleProvider({ products: table })
    await expect(Promise.resolve().then(() => apple.startPurchase({ tenant_id: "ten_x" }, { code: "pro" }, "monthly", { environment: "sandbox" }))).rejects.toMatchObject({ details: { reason: "provider_not_enabled" } })
  })
})

describe("refund status of an invoice", () => {
  it("is none, partially_refunded or refunded from the total and the refunded total", () => {
    expect(refundStatusOf({ total: "10.000" })).toBe("none")
    expect(refundStatusOf({ total: "10.000", refunded_total: "0.000" })).toBe("none")
    expect(refundStatusOf({ total: "10.000", refunded_total: "4.000" })).toBe("partially_refunded")
    expect(refundStatusOf({ total: "10.000", refunded_total: "10.000" })).toBe("refunded")
  })
})
