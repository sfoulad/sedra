import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { currencyDecimals } from "./money-precision"
import { assertNotTestLive } from "./sandbox-only"

/**
 * Controlled live payments (owner-approved D18). Live collection needs ALL of:
 *   1. SEDRA_LIVE_PAYMENTS_ENABLED=1 (platform switch),
 *   2. the business TENANT ID in SEDRA_LIVE_PAYMENTS_BUSINESSES (comma list; empty or unset = none). Ids only: a
 *      released handle could be taken by another business,
 *   3. SEDRA_LIVE_PAYMENT_MAX: a per-transaction cap in the order currency's major units (unset or invalid = no
 *      live charge at all, fail closed). One number for every currency, so live charges are BHD only for now,
 * and the business must not be a test business. Sandbox is never affected.
 */
type C = any

const parseList = (raw: string | undefined) => (raw ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)

export const liveSwitchOn = () => process.env.SEDRA_LIVE_PAYMENTS_ENABLED === "1"

/** True only when the platform switch is on and the business's tenant id is on the allowlist (handles never match). */
export const liveBusinessAllowed = (t: { id?: string | null; handle?: string | null }, env: Record<string, string | undefined> = process.env) =>
  !!t.id && env.SEDRA_LIVE_PAYMENTS_ENABLED === "1" && parseList(env.SEDRA_LIVE_PAYMENTS_BUSINESSES).includes(String(t.id).toLowerCase())

/** Provider catalog modes: "live" is listed only for a business that passes the allowlist (so Connect is off elsewhere). */
export const withLiveModes = <T extends { modes: string[] }>(providers: T[], tenant: { id?: string | null } | null | undefined, env: Record<string, string | undefined> = process.env): T[] => {
  const ok = !!tenant && liveBusinessAllowed(tenant, env)
  return providers.map((p) => (ok ? p : { ...p, modes: p.modes.filter((m) => m !== "live") }))
}

const notAuthorized = (msg: string) => new FouladError("forbidden", msg, { reason: "live_payments_not_authorized" })

/** Account create/enable: sandbox passes; live needs the switch and the allowlist (test businesses never). */
export async function assertLiveModeAllowed(c: C, tenantId: string, mode: string, msg = "Live payment processing is not authorized on Sedra yet") {
  if (mode === "sandbox") return
  await assertNotTestLive(c, tenantId, mode)
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  if (!liveBusinessAllowed(t)) throw notAuthorized(msg)
}

/** Cap as an integer count of the currency's minor units, or null when unset or not a positive decimal string. */
export function liveCapMinor(currency: string, raw: string | undefined = process.env.SEDRA_LIVE_PAYMENT_MAX): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec((raw ?? "").trim())
  if (!m) return null
  const d = currencyDecimals(currency)
  const cap = BigInt(m[1] + (m[2] ?? "").padEnd(d, "0").slice(0, d)) // extra decimals are dropped: the cap only ever shrinks
  return cap > 0n ? cap : null
}

/** Amount in minor units, rounded UP (an amount with stray decimals is never under-counted). Exact, string based. */
function amountMinor(amount: number, currency: string): bigint {
  const d = currencyDecimals(currency)
  const [i, f = ""] = amount.toFixed(d + 6).split(".")
  const whole = BigInt(i + f.slice(0, d))
  return /[1-9]/.test(f.slice(d)) ? whole + 1n : whole
}

/** Refuses a live charge above the cap, or any live charge while the cap is unset. Returns the configured cap string. */
export function assertLiveAmountWithinCap(amount: number, currency: string, env: Record<string, string | undefined> = process.env): string {
  const raw = env.SEDRA_LIVE_PAYMENT_MAX
  // P1: the cap is one number, so it can only mean one currency. Everything but BHD is refused until per-currency caps exist.
  if (currency.toLowerCase() !== "bhd") throw new FouladError("forbidden", `Live payments are only available in BHD for now (not ${currency.toUpperCase()})`, { reason: "live_currency_not_supported", currency_code: currency.toLowerCase() })
  const cap = liveCapMinor(currency, raw)
  if (cap === null) throw new FouladError("forbidden", "Live payments are not available: no valid live amount cap is configured", { reason: "live_cap_not_configured" })
  if (!Number.isFinite(amount) || amountMinor(amount, currency) > cap) {
    throw new FouladError("forbidden", `Live payment amount is over the per-transaction limit of ${String(raw).trim()} ${currency.toUpperCase()}`, { reason: "live_amount_over_cap", currency_code: currency.toLowerCase(), cap: String(raw).trim() })
  }
  return String(raw).trim()
}

/** Audit row for a live payment session about to be created (sensitive money action). A failed write blocks the charge. */
export async function auditLiveSession(c: C, tenantId: string, d: { gateway: string; amount: number; currency: string; cap: string; session_id: string }) {
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
    actor_type: "system", actor_id: "gateway", tenant_id: tenantId, capability: "payments.live_session.create", action_class: "sensitive",
    status: "success", channel: "gateway", duration_ms: 0,
    input_redacted: { tenant_id: tenantId, gateway: d.gateway, amount: d.amount, currency_code: d.currency.toLowerCase(), cap: d.cap, session_id: d.session_id } as any,
  })
}

/**
 * The provider catalog for a caller. With a business (route, or the optional `?tenant=` override) `live` is listed only
 * when the caller is a member of it and it is allowlisted. With no business (the app's tenant-less call) `live` is listed
 * when the platform switch is on and the caller is a member of at least one allowlisted tenant. A UI hint only:
 * createAccount, enable and live sessions still enforce the allowlist for the actual business.
 */
export async function providersFor(c: C, actor: { memberships?: Record<string, unknown> }, ref: unknown, catalog: any[], env: Record<string, string | undefined> = process.env) {
  if (typeof ref === "string" && ref) {
    // Lazy require: pipeline pulls in the capability registry, which loads this module through merchant-payments.
    const { resolveTenant } = require("./pipeline")
    const found = await resolveTenant(c, ref)
    return withLiveModes(catalog, found && actor.memberships?.[found.id] ? found : null, env)
  }
  const member = Object.keys(actor.memberships ?? {}).some((id) => liveBusinessAllowed({ id }, env))
  return withLiveModes(catalog, member ? { id: "member" } : null, { ...env, SEDRA_LIVE_PAYMENTS_BUSINESSES: "member", SEDRA_LIVE_PAYMENTS_ENABLED: env.SEDRA_LIVE_PAYMENTS_ENABLED })
}

/** Audit row for a platform-admin live account change, written BEFORE the change; a failed write throws so nothing changes. */
export const auditLiveAccountChange = (c: C, actor: { type: string; id: string }, action: "enable" | "disable", accountId: string, reason: string) => async (tenantId: string) => {
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
    actor_type: actor.type, actor_id: actor.id, tenant_id: tenantId, capability: `payments.live_account.${action}`, action_class: "sensitive",
    status: "success", channel: "app", duration_ms: 0, input_redacted: { id: accountId, reason } as any,
  })
}
