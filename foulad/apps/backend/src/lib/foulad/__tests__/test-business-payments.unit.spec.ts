jest.mock("../root-container", () => ({ rootContainer: () => ({ resolve: () => ({ listPayments: async () => [] }) }) }))
import { TENANT_MODULE } from "../../../modules/tenant"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { assertNotTestLive, assertPaymentProviderAllowed, assertSandboxProviderAllowed, isSandboxProvider, storefrontProviders } from "../merchant-payments"

/** S4: test businesses are sandbox-only (account creation, storefront offer and payment sessions); real businesses are unaffected. */
const TENANTS: Record<string, any> = {
  t_test: { id: "t_test", handle: "qa-shop", settings: {} },
  t_flag: { id: "t_flag", handle: "shop-x", settings: { test_business: true } },
  t_real: { id: "t_real", handle: "real-shop", settings: {} },
}
function container(accounts: any[] = [], opts: { tenantError?: boolean } = {}) {
  const services: Record<string, any> = {
    [TENANT_MODULE]: { retrieveTenant: async (id: string) => {
      if (opts.tenantError) throw new Error("connection terminated unexpectedly")
      if (!TENANTS[id]) throw Object.assign(new Error(`Tenant with id: ${id} was not found`), { type: "not_found" })
      return TENANTS[id]
    } },
    [MERCHANT_PAYMENTS_MODULE]: { listMerchantPaymentAccounts: async (f: any) => accounts.filter((a) => a.tenant_id === f.tenant_id && a.status === f.status) },
  }
  return { resolve: (k: string) => services[k] }
}
const reason = async (p: Promise<unknown>) => p.then(() => null, (e: any) => e.details?.reason ?? e.message)
const failure = async (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ status: e.status, reason: e.details?.reason, retryable: e.details?.retryable ?? false }))

describe("assertNotTestLive", () => {
  it("sandbox is always allowed", async () => {
    expect(await reason(assertNotTestLive(container([], { tenantError: true }), "t_test", "sandbox"))).toBeNull()
  })
  it("refuses live for test businesses (qa- handle or test_business flag)", async () => {
    expect(await reason(assertNotTestLive(container(), "t_test", "live"))).toBe("test_business_sandbox_only")
    expect(await reason(assertNotTestLive(container(), "t_flag", "live"))).toBe("test_business_sandbox_only")
  })
  it("fails closed when the business cannot be read: retryable 503 for a transient failure, 404 when missing", async () => {
    expect(await failure(assertNotTestLive(container([], { tenantError: true }), "t_real", "live"))).toEqual({ status: 503, reason: "tenant_unavailable", retryable: true })
    expect(await failure(assertNotTestLive(container(), "t_missing", "live"))).toEqual({ status: 404, reason: "tenant_not_found", retryable: false })
  })
  it("real businesses pass this check (the general live gate still applies elsewhere)", async () => {
    expect(await reason(assertNotTestLive(container(), "t_real", "live"))).toBeNull()
  })
})

describe("storefrontProviders", () => {
  const acc = (tenant_id: string, provider: string, mode: string) => ({ id: `${tenant_id}_${provider}_${mode}`, tenant_id, provider, mode, status: "enabled" })
  const accounts = [acc("t_test", "tap", "sandbox"), acc("t_test", "tap", "live"), acc("t_real", "tap", "sandbox"), acc("t_real", "tap", "live")]
  it("a test business offers sandbox accounts only", async () => {
    expect((await storefrontProviders(container(accounts), "t_test")).map((p) => p.id)).toEqual(["pp_sedra_sandbox", "pp_tap-sandbox_sedra"])
  })
  it("a real business offers its live accounts only: no platform sandbox, no enabled sandbox accounts", async () => {
    expect((await storefrontProviders(container(accounts), "t_real")).map((p) => p.id)).toEqual(["pp_tap_sedra"])
    const sandboxOnly = [acc("t_real", "tap", "sandbox"), acc("t_real", "credimax", "sandbox"), acc("t_real", "benefit", "sandbox")]
    expect(await storefrontProviders(container(sandboxOnly), "t_real")).toEqual([])
  })
  it("a test business keeps the platform sandbox and every enabled sandbox gateway", async () => {
    const sandboxOnly = [acc("t_flag", "tap", "sandbox"), acc("t_flag", "credimax", "sandbox"), acc("t_flag", "benefit", "sandbox")]
    expect((await storefrontProviders(container(sandboxOnly), "t_flag")).map((p) => p.id)).toEqual(["pp_sedra_sandbox", "pp_tap-sandbox_sedra", "pp_credimax-sandbox_sedra", "pp_benefit-sandbox_sedra"])
  })
  it("fails closed (sandbox only) when the business cannot be read", async () => {
    expect((await storefrontProviders(container(accounts, { tenantError: true }), "t_real")).map((p) => p.id)).toEqual(["pp_sedra_sandbox", "pp_tap-sandbox_sedra"])
  })
})

describe("payment sessions (assertPaymentProviderAllowed)", () => {
  it("test businesses may use sandbox and offline providers only", async () => {
    const c = container()
    for (const pid of ["pp_sedra_sandbox", "pp_tap-sandbox_sedra", "pp_offline_sedra", "pp_system_default"]) expect(await reason(assertPaymentProviderAllowed(c, ["t_test"], pid))).toBeNull()
    for (const pid of ["pp_tap_sedra", "pp_credimax_sedra", "pp_unknown"]) expect(await reason(assertPaymentProviderAllowed(c, ["t_test"], pid))).toBe("test_business_sandbox_only")
  })
  it("a marketplace cart with any test merchant is refused a live gateway; real-only carts are not", async () => {
    const c = container()
    expect(await reason(assertPaymentProviderAllowed(c, ["t_real", "t_flag"], "pp_tap_sedra"))).toBe("test_business_sandbox_only")
    expect(await reason(assertPaymentProviderAllowed(c, ["t_real"], "pp_tap_sedra"))).toBeNull()
    expect(await reason(assertPaymentProviderAllowed(c, [], "pp_tap_sedra"))).toBeNull()
  })
  it("a transient tenant failure is a retryable 503 for live gateways (fail closed), never for sandbox or offline", async () => {
    const c = container([], { tenantError: true })
    expect(await failure(assertPaymentProviderAllowed(c, ["t_real"], "pp_tap_sedra"))).toEqual({ status: 503, reason: "tenant_unavailable", retryable: true })
    expect(await reason(assertPaymentProviderAllowed(c, ["t_real"], "pp_offline_sedra"))).toBeNull()
  })
})

describe("sandbox payment sessions (assertSandboxProviderAllowed)", () => {
  const SANDBOX = ["pp_sedra_sandbox", "pp_tap-sandbox_sedra", "pp_benefit-sandbox_sedra", "pp_credimax-sandbox_sedra"]
  it("every sandbox-mode provider is recognised; live, offline and manual ones are not", () => {
    for (const pid of SANDBOX) expect(isSandboxProvider(pid)).toBe(true)
    for (const pid of ["pp_tap_sedra", "pp_benefit_sedra", "pp_credimax_sedra", "pp_offline_sedra", "pp_system_default"]) expect(isSandboxProvider(pid)).toBe(false)
  })
  it("a real business is refused every sandbox provider (403 sandbox_not_available_for_real_business)", async () => {
    const c = container()
    for (const pid of SANDBOX) expect(await failure(assertSandboxProviderAllowed(c, ["t_real"], pid))).toEqual({ status: 403, reason: "sandbox_not_available_for_real_business", retryable: false })
  })
  it("a cart with any real business is refused; test-only carts are allowed", async () => {
    const c = container()
    expect(await reason(assertSandboxProviderAllowed(c, ["t_test", "t_real"], "pp_sedra_sandbox"))).toBe("sandbox_not_available_for_real_business")
    for (const pid of SANDBOX) expect(await reason(assertSandboxProviderAllowed(c, ["t_test", "t_flag"], pid))).toBeNull()
  })
  it("live, offline and manual providers are not this check's concern (live stays gated elsewhere)", async () => {
    const c = container()
    for (const pid of ["pp_tap_sedra", "pp_offline_sedra", "pp_system_default"]) expect(await reason(assertSandboxProviderAllowed(c, ["t_real"], pid))).toBeNull()
  })
  it("fails closed when the business cannot be read", async () => {
    expect(await failure(assertSandboxProviderAllowed(container([], { tenantError: true }), ["t_test"], "pp_sedra_sandbox"))).toEqual({ status: 503, reason: "tenant_unavailable", retryable: true })
  })
})

describe("tenantsOfCart (S4 strict mode)", () => {
  const { tenantsOfCart } = require("../onboarding/commercial-gate")
  const { ContainerRegistrationKeys } = require("@medusajs/framework/utils")
  const { MARKETPLACE_MODULE } = require("../../../modules/marketplace")
  const { TenantScope } = require("../scope")
  const cart = (listings: () => Promise<any[]>) => ({ resolve: (k: string) => k === ContainerRegistrationKeys.QUERY
    ? { graph: async () => ({ data: [{ id: "cart_1", sales_channel_id: "sc_1", items: [{ product_id: "prod_1" }] }] }) }
    : k === MARKETPLACE_MODULE ? { listMarketplaceListings: listings } : null })
  beforeEach(() => jest.spyOn(TenantScope, "tenantOfSalesChannel").mockResolvedValue("t_market"))
  afterEach(() => jest.restoreAllMocks())
  it("includes listed merchants", async () => {
    expect(await tenantsOfCart(cart(async () => [{ merchant_tenant_id: "t_test" }]), "cart_1", { strict: true })).toEqual(["t_market", "t_test"])
  })
  it("a failed listings lookup keeps the commercial-lock behaviour (owner only) but fails closed in strict mode", async () => {
    const c = cart(async () => { throw new Error("listings unavailable") })
    expect(await tenantsOfCart(c, "cart_1")).toEqual(["t_market"])
    expect(await failure(tenantsOfCart(c, "cart_1", { strict: true }))).toEqual({ status: 503, reason: "tenant_unavailable", retryable: true })
  })
})
