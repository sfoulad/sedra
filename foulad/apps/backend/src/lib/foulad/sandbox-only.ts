import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { isTestBusiness } from "./test-business"
import { PROVIDERS } from "./payment-providers"

/**
 * S4: test businesses are sandbox-only, permanently: they never take real money, even once live processing is
 * authorized. Every check fails closed: a business that cannot be read is never treated as a real one. A missing
 * business is not_found; a transient lookup failure is a retryable 503 (tenant_unavailable), not the test-business
 * refusal, so a real business is told to retry instead of being called a test business.
 */
type C = any

export async function businessKind(c: C, tenantId: string): Promise<"test" | "real"> {
  let t: any
  try {
    t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  } catch (e: any) {
    if (e?.type === "not_found" || /not.?found/i.test(String(e?.message ?? ""))) t = null
    else throw new FouladError("unavailable", "The business could not be checked right now. Try again shortly.", { reason: "tenant_unavailable", retryable: true })
  }
  if (!t) throw new FouladError("not_found", "Business not found", { reason: "tenant_not_found" })
  return isTestBusiness(t) ? "test" : "real"
}

/** Refuses a non-sandbox payment account or session for a test business. */
export async function assertNotTestLive(c: C, tenantId: string, mode: string) {
  if (mode === "sandbox") return
  if ((await businessKind(c, tenantId)) === "test") throw new FouladError("forbidden", "Test businesses can only use sandbox payment accounts", { reason: "test_business_sandbox_only" })
}

/** Payment providers a test business may start sessions with: sandbox gateways and offline/manual (no money moves through Sedra). */
export const testBusinessMayUseProvider = (providerId: string) => /sandbox/.test(providerId) || providerId === "pp_offline_sedra" || providerId === "pp_system_default"

/**
 * S4 at checkout: a cart of (or listing products of) a test business may not start a payment session with a live
 * gateway. Real businesses are not affected.
 */
export async function assertPaymentProviderAllowed(c: C, tenantIds: string[], providerId: string) {
  if (testBusinessMayUseProvider(providerId)) return
  for (const t of tenantIds) if ((await businessKind(c, t)) === "test") throw new FouladError("forbidden", "Test businesses can only take sandbox payments", { reason: "test_business_sandbox_only" })
}

/**
 * Sandbox-mode payment providers: the platform sandbox (pp_sedra_sandbox) and every gateway's sandbox provider
 * (medusa_provider_ids.sandbox). Any provider id containing "sandbox" counts too, so a new sandbox provider is never
 * treated as a real one.
 */
export const SANDBOX_PROVIDER_IDS: ReadonlySet<string> = new Set(
  PROVIDERS.flatMap((p) => [p.medusa_provider_ids?.sandbox, p.modes.length === 1 && p.modes[0] === "sandbox" ? p.medusa_provider_id : null]).filter((x): x is string => !!x)
)
export const isSandboxProvider = (providerId: string) => SANDBOX_PROVIDER_IDS.has(providerId) || /sandbox/.test(providerId)

const realSandboxRefusal = () =>
  new FouladError("forbidden", "Sandbox (test) payment methods are only available on test businesses", { reason: "sandbox_not_available_for_real_business" })

/**
 * The reverse of S4: a real business never takes a sandbox payment. Its public storefront would otherwise accept a
 * test card and the business would fulfil an order nobody paid for. Merchants may still connect, verify and enable
 * sandbox accounts; only checkout refuses them. Fails closed like businessKind (503 while the business cannot be read).
 * Every business in the cart (marketplace owner and listed merchants) must be a test business.
 */
export async function assertSandboxProviderAllowed(c: C, tenantIds: string[], providerId: string) {
  if (!isSandboxProvider(providerId)) return
  for (const t of tenantIds) if ((await businessKind(c, t)) === "real") throw realSandboxRefusal()
}

/** Same rule by account mode, for a gateway at the point of use (initiatePayment). */
export async function assertNotRealSandbox(c: C, tenantId: string, mode: string) {
  if (mode !== "sandbox") return
  if ((await businessKind(c, tenantId)) === "real") throw realSandboxRefusal()
}
