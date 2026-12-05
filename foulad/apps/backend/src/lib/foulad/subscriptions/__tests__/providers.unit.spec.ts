import { FouladError } from "../../errors"
import { SUBSCRIPTION_CHARGING_LIVE, assertChargingAllowed, isChargingLive, setChargingLiveOverrideForTests } from "../charging-guard"
import { appleProductId, createAppleProvider, mapAppleNotification, type AppleVerifier } from "../providers/apple"
import { appAccountTokenToTenantId, tenantIdToAppAccountToken } from "../providers/account-token"
import { mapTapEvent, tapProvider, type TapVerifier } from "../providers/tap"
import { sandboxProvider } from "../providers/sandbox"
import { manualProvider } from "../providers/manual"
import { availableProviders, getProvider } from "../providers"
import { BILLING_MODE } from "../../billing"

const TENANT = "ten_01KB9V3QXH5M7YPN2R8D4GT6WE"
const NOW_MS = Date.parse("2026-12-10T09:00:00.000Z")
const EXPIRES_MS = Date.parse("2027-01-10T09:00:00.000Z")

/* Hand written fixtures following Apple's public documentation shapes; no real data, no keys. */
const jws = (payload: unknown, sig = "valid") => `eyJhbGciOiJGQUtFIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`
const appleVerifier: AppleVerifier = {
  async verifyJws<T>(token: string) {
    const [, body, sig] = token.split(".")
    if (sig !== "valid") throw new FouladError("unauthenticated", "Invalid JWS signature", { reason: "invalid_signature" })
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T
  },
}
const tx = (o: Record<string, unknown> = {}) => ({
  transactionId: "2000000000000002", originalTransactionId: "2000000000000001", productId: "sedra.pro.monthly", appAccountToken: tenantIdToAppAccountToken(TENANT),
  purchaseDate: NOW_MS, expiresDate: EXPIRES_MS, environment: "Sandbox", type: "Auto-Renewable Subscription", ...o,
})
const notification = (notificationType: string, o: { subtype?: string; env?: string; tx?: Record<string, unknown>; renewal?: Record<string, unknown>; uuid?: string; sig?: string } = {}) => ({
  signedPayload: jws({
    notificationType, ...(o.subtype ? { subtype: o.subtype } : {}), notificationUUID: o.uuid ?? "11111111-2222-3333-4444-555555555555", version: "2.0", signedDate: NOW_MS,
    data: { environment: o.env ?? "Sandbox", bundleId: "one.sedra.app", status: 1, signedTransactionInfo: jws(tx(o.tx)), ...(o.renewal ? { signedRenewalInfo: jws(o.renewal) } : {}) },
  }, o.sig),
})

describe("production charging guard", () => {
  it("is off. Changing this constant is the owner's commercial decision and must be a reviewed change that updates this test", () => {
    expect(SUBSCRIPTION_CHARGING_LIVE).toBe(false)
    expect(isChargingLive()).toBe(false)
    expect(BILLING_MODE).toBe("sandbox")
  })
  it("refuses with subscription_charging_not_enabled and no env flag can change that", () => {
    process.env.SUBSCRIPTION_CHARGING_LIVE = "true"
    process.env.SEDRA_SUBSCRIPTION_CHARGING_LIVE = "1"
    try {
      expect(() => assertChargingAllowed("Tap live charge")).toThrow(FouladError)
      try { assertChargingAllowed("Tap live charge") } catch (e: any) {
        expect(e.status).toBe(403)
        expect(e.details).toMatchObject({ reason: "subscription_charging_not_enabled" })
        expect(e.toJSON().user_message.en).toMatch(/subscription/i)
      }
      expect(isChargingLive()).toBe(false)
    } finally {
      delete process.env.SUBSCRIPTION_CHARGING_LIVE
      delete process.env.SEDRA_SUBSCRIPTION_CHARGING_LIVE
    }
  })
  it("every real-money provider path refuses; sandbox does not", async () => {
    const account = { tenant_id: TENANT }
    const plan = { code: "pro" }
    const reason = async (fn: () => unknown) => { try { await fn() } catch (e: any) { return e.details?.reason } }
    expect(await reason(() => getProvider("apple").startPurchase(account, plan, "monthly"))).toBe("subscription_charging_not_enabled")
    expect(await reason(() => getProvider("apple").startPurchase(account, plan, "monthly", { environment: "production" }))).toBe("subscription_charging_not_enabled")
    // Tap with no sandbox configuration, and Tap in live mode, are the production charging path.
    expect(await reason(() => getProvider("tap").startPurchase(account, plan, "monthly"))).toBe("subscription_charging_not_enabled")
    const saved = { m: process.env.SEDRA_BILLING_TAP_MODE, k: process.env.SEDRA_BILLING_TAP_SECRET_KEY }
    process.env.SEDRA_BILLING_TAP_MODE = "live"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = "sk_live_" + "x".repeat(20)
    try { expect(await reason(() => getProvider("tap").startPurchase(account, plan, "monthly"))).toBe("subscription_charging_not_enabled") }
    finally { if (saved.m === undefined) delete process.env.SEDRA_BILLING_TAP_MODE; else process.env.SEDRA_BILLING_TAP_MODE = saved.m; if (saved.k === undefined) delete process.env.SEDRA_BILLING_TAP_SECRET_KEY; else process.env.SEDRA_BILLING_TAP_SECRET_KEY = saved.k }
    expect(await reason(() => getProvider("manual").startPurchase(account, plan, "monthly"))).toBe("subscription_charging_not_enabled")
    expect((await getProvider("sandbox").startPurchase(account, plan, "monthly")).kind).toBe("applied")
  })
  it("providers report that charging is not live", () => {
    // Tap first (primary); none is live. Only the internal sandbox is usable when Tap billing is not configured.
    expect(availableProviders()).toEqual([
      { id: "tap", invoicing: "sedra", live: false, available: false },
      { id: "sandbox", invoicing: "sedra", live: false, available: true },
      { id: "manual", invoicing: "sedra", live: false, available: false },
    ])
    for (const id of ["sandbox", "apple", "tap", "manual"] as const) expect(getProvider(id).chargingLive()).toBe(false)
  })
  it("once charging is live the sandbox is not listed as available and Tap follows its configuration", () => {
    setChargingLiveOverrideForTests(true)
    const keep = { m: process.env.SEDRA_BILLING_TAP_MODE, k: process.env.SEDRA_BILLING_TAP_SECRET_KEY }
    try {
      delete process.env.SEDRA_BILLING_TAP_MODE; delete process.env.SEDRA_BILLING_TAP_SECRET_KEY
      expect(availableProviders().map((p) => [p.id, p.live, p.available])).toEqual([["tap", true, false], ["sandbox", false, false], ["manual", true, false]])
      process.env.SEDRA_BILLING_TAP_MODE = "live"; process.env.SEDRA_BILLING_TAP_SECRET_KEY = "sk_live_" + "z".repeat(20)
      expect(availableProviders().find((p) => p.id === "tap")!.available).toBe(true)
    } finally {
      setChargingLiveOverrideForTests(null)
      if (keep.m === undefined) delete process.env.SEDRA_BILLING_TAP_MODE; else process.env.SEDRA_BILLING_TAP_MODE = keep.m
      if (keep.k === undefined) delete process.env.SEDRA_BILLING_TAP_SECRET_KEY; else process.env.SEDRA_BILLING_TAP_SECRET_KEY = keep.k
    }
    expect(isChargingLive()).toBe(false)
  })
  it("the test override exists only under a test runner and is not an environment flag", () => {
    const id = process.env.JEST_WORKER_ID
    delete process.env.JEST_WORKER_ID
    try { expect(() => setChargingLiveOverrideForTests(true)).toThrow(/tests only/) } finally { process.env.JEST_WORKER_ID = id }
    process.env.SEDRA_SUBSCRIPTION_CHARGING_LIVE = "1"; process.env.SUBSCRIPTION_CHARGING_LIVE = "true"
    try { expect(isChargingLive()).toBe(false) } finally { delete process.env.SEDRA_SUBSCRIPTION_CHARGING_LIVE; delete process.env.SUBSCRIPTION_CHARGING_LIVE }
  })
  it("an unknown provider id is refused", () => {
    expect(() => getProvider("paypal")).toThrow(/Unknown billing provider/)
  })
})

describe("appAccountToken", () => {
  it("maps a tenant id to a UUID and back", () => {
    const t = tenantIdToAppAccountToken(TENANT)
    expect(t).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(appAccountTokenToTenantId(t)).toBe(TENANT)
    expect(appAccountTokenToTenantId(t.toUpperCase())).toBe(TENANT)
  })
  it("round trips many ids and rejects what is not a token", () => {
    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    for (let i = 0; i < 200; i++) {
      let u = String(i % 8)
      for (let j = 0; j < 25; j++) u += alphabet[(i * 7 + j * 13 + (i >> 2)) % 32]
      expect(appAccountTokenToTenantId(tenantIdToAppAccountToken(`ten_${u}`))).toBe(`ten_${u}`)
    }
    expect(appAccountTokenToTenantId("not-a-uuid")).toBeNull()
    expect(appAccountTokenToTenantId(undefined)).toBeNull()
    expect(() => tenantIdToAppAccountToken("cat_123")).toThrow()
  })
})

describe("sandbox provider", () => {
  it("applies at once with a normalized purchased event, or plan_changed for an upgrade, and moves no money", async () => {
    const now = new Date("2026-12-10T09:00:00Z")
    const buy = await sandboxProvider.startPurchase({ tenant_id: TENANT }, { code: "pro" }, "yearly", { now, event_id: "x1" })
    expect(buy).toEqual({ kind: "applied", event: { provider: "sandbox", provider_event_id: "sandbox:x1", tenant_id: TENANT, provider_subscription_id: `sandbox:${TENANT}`, type: "purchased", plan_code: "pro", cycle: "yearly", occurred_at: now.toISOString(), live: false } })
    const up: any = await sandboxProvider.startPurchase({ tenant_id: TENANT }, { code: "growth" }, "monthly", { now, direction: "upgrade" })
    expect(up.kind === "applied" && up.event.type).toBe("plan_changed")
  })
  it("normalizes only sandbox events and never marks them live", async () => {
    const ev = { provider: "sandbox", provider_event_id: "a", provider_subscription_id: "s", type: "expired", occurred_at: "2026-12-10T09:00:00Z", live: true }
    expect((await sandboxProvider.normalizeEvent(ev, undefined))?.live).toBe(false)
    await expect(sandboxProvider.normalizeEvent({ ...ev, provider: "apple" }, undefined)).rejects.toMatchObject({ details: { reason: "invalid_event" } })
    await expect(sandboxProvider.normalizeEvent({ ...ev, type: "bogus" }, undefined)).rejects.toBeInstanceOf(FouladError)
  })
})

describe("manual provider", () => {
  it("refuses events while charging is off", async () => {
    const ev = { provider: "manual", provider_event_id: "m1", provider_subscription_id: "s", type: "purchased", plan_code: "pro", occurred_at: "2026-12-10T09:00:00Z" }
    await expect(manualProvider.normalizeEvent(ev, undefined)).rejects.toMatchObject({ details: { reason: "subscription_charging_not_enabled" } })
  })
})

describe("Apple App Store Server Notifications v2", () => {
  // The product table comes from the commercial catalogue (offer.provider_prices.apple.product_ids), never from code.
  const APPLE_PRODUCTS = {
    "sedra.pro.monthly": { plan_code: "pro", cycle: "monthly" }, "sedra.pro.yearly": { plan_code: "pro", cycle: "yearly" },
    "sedra.growth.monthly": { plan_code: "growth", cycle: "monthly" }, "sedra.growth.yearly": { plan_code: "growth", cycle: "yearly" },
  } as const
  const apple = createAppleProvider({ products: APPLE_PRODUCTS as any })
  beforeAll(() => { process.env.SEDRA_BILLING_APPLE_ENABLED = "true" })
  afterAll(() => { delete process.env.SEDRA_BILLING_APPLE_ENABLED })

  it("has the documented provider properties and product table", () => {
    expect(apple.id).toBe("apple")
    expect(apple.invoicing).toBe("provider")
    expect(APPLE_PRODUCTS["sedra.pro.monthly"]).toEqual({ plan_code: "pro", cycle: "monthly" })
    expect(appleProductId("growth", "yearly", APPLE_PRODUCTS as any)).toBe("sedra.growth.yearly")
    expect(appleProductId("start", "monthly", APPLE_PRODUCTS as any)).toBeNull()
  })

  it("startPurchase gives a StoreKit instruction in sandbox and never in production while charging is off", async () => {
    const i = await apple.startPurchase({ tenant_id: TENANT }, { code: "pro" }, "yearly", { environment: "sandbox" })
    expect(i).toEqual({ kind: "storekit", product_id: "sedra.pro.yearly", app_account_token: tenantIdToAppAccountToken(TENANT), environment: "sandbox" })
    expect(() => apple.startPurchase({ tenant_id: TENANT }, { code: "pro" }, "yearly")).toThrow(/not enabled/)
    expect(() => apple.startPurchase({ tenant_id: TENANT }, { code: "enterprise" }, "yearly", { environment: "sandbox" })).toThrow(/No App Store product/)
  })

  it.each([
    ["SUBSCRIBED", "INITIAL_PURCHASE", "purchased"],
    ["SUBSCRIBED", "RESUBSCRIBE", "purchased"],
    ["DID_RENEW", undefined, "renewed"],
    ["DID_RENEW", "BILLING_RECOVERY", "recovered"],
    ["DID_FAIL_TO_RENEW", undefined, "payment_failed"],
    ["DID_FAIL_TO_RENEW", "GRACE_PERIOD", "payment_failed"],
    ["DID_CHANGE_RENEWAL_STATUS", "AUTO_RENEW_DISABLED", "cancelled"],
    ["DID_CHANGE_RENEWAL_STATUS", "AUTO_RENEW_ENABLED", "plan_changed"],
    ["DID_CHANGE_RENEWAL_PREF", "UPGRADE", "plan_changed"],
    ["DID_CHANGE_RENEWAL_PREF", "DOWNGRADE", "plan_changed"],
    ["OFFER_REDEEMED", "INITIAL_PURCHASE", "purchased"],
    ["OFFER_REDEEMED", "UPGRADE", "plan_changed"],
    ["EXPIRED", "VOLUNTARY", "expired"],
    ["EXPIRED", "BILLING_RETRY", "expired"],
    ["GRACE_PERIOD_EXPIRED", undefined, "expired"],
    ["REFUND", undefined, "refunded"],
    ["REVOKE", undefined, "refunded"],
    ["RENEWAL_EXTENDED", undefined, "renewed"],
    ["PRICE_INCREASE", "PENDING", null],
    ["TEST", undefined, null],
    ["CONSUMPTION_REQUEST", undefined, null],
    ["REFUND_DECLINED", undefined, null],
  ])("maps %s / %s to %s", (type, subtype, expected) => {
    expect(mapAppleNotification(type, subtype)).toBe(expected)
  })

  it("normalizes a renewal: tenant from appAccountToken, plan and cycle from the product table, period end from expiresDate", async () => {
    const e = await apple.normalizeEvent(notification("DID_RENEW", { uuid: "aaaaaaaa-0000-0000-0000-000000000001" }), appleVerifier)
    expect(e).toEqual({
      provider: "apple", provider_event_id: "aaaaaaaa-0000-0000-0000-000000000001", tenant_id: TENANT, provider_subscription_id: "2000000000000001",
      type: "renewed", plan_code: "pro", cycle: "monthly", period_end: "2027-01-10T09:00:00.000Z", occurred_at: "2026-12-10T09:00:00.000Z", live: false,
    })
  })

  it("an upgrade names the new product; a downgrade names the product Apple will renew with", async () => {
    const up = await apple.normalizeEvent(notification("DID_CHANGE_RENEWAL_PREF", { subtype: "UPGRADE", tx: { productId: "sedra.growth.monthly" }, renewal: { autoRenewProductId: "sedra.growth.monthly" } }), appleVerifier)
    expect(up).toMatchObject({ type: "plan_changed", plan_code: "growth", cycle: "monthly" })
    expect(up!.period_end).toBeUndefined()
    const down = await apple.normalizeEvent(notification("DID_CHANGE_RENEWAL_PREF", { subtype: "DOWNGRADE", tx: { productId: "sedra.growth.monthly" }, renewal: { autoRenewProductId: "sedra.pro.monthly" } }), appleVerifier)
    expect(down).toMatchObject({ type: "plan_changed", plan_code: "pro", cycle: "monthly" })
  })

  it("auto renew off normalizes to cancelled, without a period end", async () => {
    const e = await apple.normalizeEvent(notification("DID_CHANGE_RENEWAL_STATUS", { subtype: "AUTO_RENEW_DISABLED" }), appleVerifier)
    expect(e).toMatchObject({ type: "cancelled", tenant_id: TENANT })
    expect(e!.period_end).toBeUndefined()
  })

  it("leaves the plan out for a product it does not know, and the tenant out for a token it did not issue", async () => {
    const e = await apple.normalizeEvent(notification("DID_RENEW", { tx: { productId: "other.product", appAccountToken: "not-a-uuid" } }), appleVerifier)
    expect(e!.plan_code).toBeUndefined()
    expect(e!.tenant_id).toBeUndefined()
  })

  it("acknowledges notifications that mean nothing for the subscription as null", async () => {
    expect(await apple.normalizeEvent(notification("PRICE_INCREASE", { subtype: "ACCEPTED" }), appleVerifier)).toBeNull()
  })

  it("rejects an invalid signature, a missing payload and a notification without a transaction", async () => {
    await expect(apple.normalizeEvent(notification("DID_RENEW", { sig: "forged" }), appleVerifier)).rejects.toMatchObject({ details: { reason: "invalid_signature" } })
    await expect(apple.normalizeEvent({}, appleVerifier)).rejects.toMatchObject({ details: { reason: "invalid_event" } })
    const noTx = { signedPayload: jws({ notificationType: "DID_RENEW", notificationUUID: "u", signedDate: NOW_MS, data: { environment: "Sandbox" } }) }
    await expect(apple.normalizeEvent(noTx, appleVerifier)).rejects.toMatchObject({ details: { reason: "invalid_event" } })
  })

  it("refuses a Production notification while charging is off, even an irrelevant one", async () => {
    await expect(apple.normalizeEvent(notification("DID_RENEW", { env: "Production", tx: { environment: "Production" } }), appleVerifier)).rejects.toMatchObject({ details: { reason: "subscription_charging_not_enabled" } })
    await expect(apple.normalizeEvent(notification("TEST", { env: "Production" }), appleVerifier)).rejects.toMatchObject({ details: { reason: "subscription_charging_not_enabled" } })
  })

  it("never calls out: the only I/O is the injected verifier", async () => {
    const calls: string[] = []
    const spy: AppleVerifier = { verifyJws: async (t: string) => { calls.push(t.slice(-5)); return appleVerifier.verifyJws(t) } }
    const g = jest.spyOn(global, "fetch" as any).mockImplementation(() => { throw new Error("network call") })
    try { await apple.normalizeEvent(notification("DID_RENEW", { renewal: { autoRenewStatus: 1 } }), spy) } finally { g.mockRestore() }
    expect(calls.length).toBe(3)
  })
})

describe("Tap webhooks", () => {
  const ok: TapVerifier = { verify: (_b, h) => h === "valid-hash" }
  const base = { object: "charge", live_mode: false, created: NOW_MS, metadata: { tenant_id: TENANT, plan_code: "pro", cycle: "monthly" }, subscription: { id: "sub_TS01" } }
  const hook = (o: Record<string, unknown>, hashstring: string | undefined = "valid-hash") => ({ body: { ...base, ...o }, hashstring })

  it("has the documented provider properties", () => {
    expect(tapProvider.id).toBe("tap")
    expect(tapProvider.invoicing).toBe("sedra")
  })

  it.each([
    [{ object: "charge", status: "CAPTURED", metadata: { initial: "true" } }, "purchased"],
    [{ object: "charge", status: "CAPTURED" }, "renewed"],
    [{ object: "charge", status: "FAILED" }, "payment_failed"],
    [{ object: "charge", status: "DECLINED" }, "payment_failed"],
    [{ object: "charge", status: "TIMEDOUT" }, "payment_failed"],
    [{ object: "charge", status: "INITIATED" }, null],
    [{ object: "refund", status: "SUCCEEDED" }, "refunded"],
    [{ object: "subscription", status: "CANCELLED" }, "cancelled"],
    [{ object: "subscription", status: "EXPIRED" }, "expired"],
    [{ object: "subscription", status: "ACTIVE" }, null],
    [{ object: "customer", status: "x" }, null],
  ])("maps %j to %s", (o, expected) => {
    expect(mapTapEvent({ id: "x", ...(o as any) })).toBe(expected)
  })

  it("normalizes a captured first charge: tenant from metadata, plan and cycle from metadata", async () => {
    const e = await tapProvider.normalizeEvent(hook({ id: "chg_TS0001", status: "CAPTURED", metadata: { tenant_id: TENANT, plan_code: "pro", cycle: "yearly", initial: "true" } }), ok)
    expect(e).toEqual({
      provider: "tap", provider_event_id: "chg_TS0001:CAPTURED", tenant_id: TENANT, provider_subscription_id: "sub_TS01", type: "purchased", plan_code: "pro", cycle: "yearly",
      occurred_at: "2026-12-10T09:00:00.000Z", live: false,
    })
  })

  it("the same charge in two statuses is two events", async () => {
    const a = await tapProvider.normalizeEvent(hook({ id: "chg_TS0002", status: "FAILED" }), ok)
    const b = await tapProvider.normalizeEvent(hook({ id: "chg_TS0002", status: "CAPTURED" }), ok)
    expect(a!.provider_event_id).not.toBe(b!.provider_event_id)
    expect(a!.type).toBe("payment_failed")
  })

  it("a subscription object is its own subscription id and carries its next due date", async () => {
    const e = await tapProvider.normalizeEvent(hook({ object: "subscription", id: "sub_TS77", subscription: undefined, status: "EXPIRED", term: { due: EXPIRES_MS } }), ok)
    expect(e).toMatchObject({ provider_subscription_id: "sub_TS77", type: "expired", period_end: "2027-01-10T09:00:00.000Z" })
  })

  it("does not trust a body whose hash does not verify", async () => {
    await expect(tapProvider.normalizeEvent(hook({ id: "c", status: "CAPTURED" }, "wrong"), ok)).rejects.toMatchObject({ details: { reason: "invalid_signature" }, status: 401 })
    await expect(tapProvider.normalizeEvent({ body: { ...base, id: "c", status: "CAPTURED" } }, ok)).rejects.toMatchObject({ details: { reason: "invalid_signature" } })
    await expect(tapProvider.normalizeEvent({ nope: true }, ok)).rejects.toMatchObject({ details: { reason: "invalid_event" } })
  })

  it("leaves the tenant out when metadata has none (the orchestrator then resolves by subscription id)", async () => {
    const e = await tapProvider.normalizeEvent(hook({ id: "c1", status: "CAPTURED", metadata: {} }), ok)
    expect(e!.tenant_id).toBeUndefined()
  })

  it("refuses a live event while charging is off, and a charge with no subscription is invalid", async () => {
    await expect(tapProvider.normalizeEvent(hook({ id: "c2", status: "CAPTURED", live_mode: true }), ok)).rejects.toMatchObject({ details: { reason: "subscription_charging_not_enabled" } })
    await expect(tapProvider.normalizeEvent(hook({ id: "c3", status: "CAPTURED", subscription: null }), ok)).rejects.toMatchObject({ details: { reason: "invalid_event" } })
  })

  it("startPurchase is refused by the charging guard unless Tap runs in sandbox mode", async () => {
    await expect(Promise.resolve().then(() => tapProvider.startPurchase({ tenant_id: TENANT }, { code: "pro" }, "monthly"))).rejects.toMatchObject({ details: { reason: "subscription_charging_not_enabled" } })
  })
})
