import { ContainerRegistrationKeys, MathBN } from "@medusajs/framework/utils"
import { MERCHANT_PAYMENTS_MODULE } from "../../modules/merchant-payments"
import { FouladError } from "./errors"
import { checkoutBlockedFor, providerOf, PROVIDERS, type ProviderDef } from "./payment-providers"
import { fingerprintOf, open, seal } from "./secret-box"
import { fmtMoney } from "./booking/engine"
import { gatewayOf, sanitizeDetail } from "./gateways"
import { credentialsOf } from "./gateway-runtime"
import { assertNotTestLive, businessKind } from "./sandbox-only"
import { assertLiveModeAllowed, liveCapMinor } from "./live-payments"

/**
 * MERCHANT commerce payments: each business connects its own gateway accounts and receives its customers'
 * money directly. Sedra stores credentials encrypted and never returns them. Live processing is not
 * authorized on this platform yet: only sandbox accounts can be created.
 */
type C = any
const svc = (c: C) => c.resolve(MERCHANT_PAYMENTS_MODULE)
export { assertNotTestLive, assertPaymentProviderAllowed, assertSandboxProviderAllowed, isSandboxProvider, testBusinessMayUseProvider } from "./sandbox-only"
const aadOf = (tenantId: string, provider: string, mode: string) => `sedra-mpa:${tenantId}:${provider}:${mode}`

export function view(a: any) {
  const def = providerOf(a.provider)
  return {
    id: a.id,
    provider: a.provider,
    provider_name: def?.name ?? a.provider,
    integration: def?.integration ?? "planned",
    // Additive: implementation state and what the provider still has to supply.
    implementation: def?.implementation ?? null,
    pending_requirements: def?.requirements ?? [],
    // Additive: configuration state of this account (sandbox only), e.g. what the provider still has to confirm.
    state: a.mode === "sandbox" ? def?.sandbox_state ?? null : null,
    mode: a.mode,
    status: a.status,
    display_name: a.display_name,
    config: a.config ?? {},
    secrets: Object.fromEntries(Object.entries(a.secret_fields ?? {}).map(([k, v]: any) => [k, { set: true, fingerprint: v.fingerprint, updated_at: v.updated_at }])),
    last_error: a.last_error,
    verified_at: a.verified_at,
    enabled_at: a.enabled_at,
    created_at: a.created_at,
    updated_at: a.updated_at,
  }
}

async function event(c: C, a: any, kind: string, actor: string, detail?: Record<string, unknown>) {
  await svc(c).createMerchantPaymentEvents({ tenant_id: a.tenant_id, account_id: a.id, kind, actor, detail: detail ?? null })
}

async function own(c: C, tenantId: string, id: string) {
  const [a] = await svc(c).listMerchantPaymentAccounts({ id, tenant_id: tenantId }, { take: 1 })
  if (!a || a.status === "removed") throw new FouladError("not_found", "Payment account not found")
  return a
}

export async function listAccounts(c: C, tenantId: string) {
  const rows = await svc(c).listMerchantPaymentAccounts({ tenant_id: tenantId, status: { $ne: "removed" } }, { take: 50, order: { created_at: "ASC" } })
  return rows.map(view)
}

/** Validates a submitted config against the provider's field metadata and splits public settings from secrets. */
function split(def: ProviderDef, mode: "sandbox" | "live", input: Record<string, unknown>) {
  const known = new Map(def.fields.map((x) => [x.key, x]))
  const unknown = Object.keys(input).filter((k) => !known.has(k))
  if (unknown.length) throw new FouladError("invalid_input", `Unknown fields for ${def.name}: ${unknown.join(", ")}`, { fields: unknown })
  const pub: Record<string, string> = {}
  const sec: Record<string, string> = {}
  for (const [k, raw] of Object.entries(input)) {
    if (raw === null || raw === undefined || raw === "") continue
    if (typeof raw !== "string" || raw.length > 512) throw new FouladError("invalid_input", `${k} must be text`, { field: k })
    const fd = known.get(k)!
    const v = raw.trim()
    if (fd.pattern && !new RegExp(fd.pattern).test(v)) throw new FouladError("invalid_input", `${fd.label.en} has an invalid format`, { field: k })
    if (mode === "sandbox" && fd.sandbox_pattern && !new RegExp(fd.sandbox_pattern).test(v)) {
      throw new FouladError("invalid_input", `${fd.label.en} is not a test credential; only sandbox credentials are accepted`, { field: k, reason: "live_credential_in_sandbox" })
    }
    // The reverse: a live account never holds a test credential (it would silently run test payments as "live").
    if (mode === "live" && fd.sandbox_pattern && new RegExp(fd.sandbox_pattern).test(v)) {
      throw new FouladError("invalid_input", `${fd.label.en} is a test credential; a live account needs live credentials`, { field: k, reason: "test_credential_in_live" })
    }
    ;(fd.secret ? sec : pub)[k] = v
  }
  return { pub, sec }
}

const complete = (def: ProviderDef, pub: Record<string, string>, secretKeys: string[]) =>
  def.fields.filter((x) => x.required).every((x) => (x.secret ? secretKeys.includes(x.key) : !!pub[x.key]))

export async function createAccount(c: C, tenantId: string, actor: string, b: { provider: string; mode: "sandbox" | "live"; display_name?: string; config: Record<string, unknown> }) {
  const def = providerOf(b.provider)
  if (!def) throw new FouladError("invalid_input", "Unknown payment provider", { provider: b.provider })
  if (!def.needs_account) throw new FouladError("invalid_input", `${def.name} needs no account`)
  await assertLiveModeAllowed(c, tenantId, b.mode, "Live payment processing is not authorized on Sedra yet. Connect a sandbox account.")
  const existing = await svc(c).listMerchantPaymentAccounts({ tenant_id: tenantId, provider: b.provider, mode: b.mode, status: { $ne: "removed" } }, { take: 1 })
  if (existing.length) throw new FouladError("conflict", "This business already has this account; update it instead", { account_id: existing[0].id })
  const { pub, sec } = split(def, b.mode, b.config ?? {})
  const now = new Date().toISOString()
  const sealed = Object.keys(sec).length ? seal(sec, aadOf(tenantId, b.provider, b.mode)) : null
  const a = await svc(c).createMerchantPaymentAccounts({
    tenant_id: tenantId, provider: b.provider, mode: b.mode, display_name: b.display_name ?? null, config: pub,
    secret_box: sealed?.box ?? null, secret_key_id: sealed?.key_id ?? null,
    secret_fields: Object.fromEntries(Object.entries(sec).map(([k, v]) => [k, { fingerprint: fingerprintOf(v), updated_at: now }])),
    secrets_updated_at: sealed ? new Date() : null,
    status: complete(def, pub, Object.keys(sec)) ? "configured" : "draft", updated_by: actor,
  })
  await event(c, a, "created", actor, { fields: [...Object.keys(pub), ...Object.keys(sec)] })
  return view(a)
}

/** Partial update. Secret fields that are sent replace the stored ones; omitted secrets are kept. Credential changes require re-verification. */
export async function updateAccount(c: C, tenantId: string, id: string, actor: string, b: { display_name?: string | null; config?: Record<string, unknown> }) {
  const a = await own(c, tenantId, id)
  const def = providerOf(a.provider)!
  const patch: any = { updated_by: actor }
  if (b.display_name !== undefined) patch.display_name = b.display_name
  let changed: string[] = []
  if (b.config && Object.keys(b.config).length) {
    const { pub, sec } = split(def, a.mode, b.config)
    const config = { ...(a.config ?? {}), ...pub }
    for (const [k, v] of Object.entries(b.config)) if (v === null || v === "") delete config[k]
    let secrets: Record<string, string> = a.secret_box ? open(a.secret_box, a.secret_key_id, aadOf(tenantId, a.provider, a.mode)) : {}
    secrets = { ...secrets, ...sec }
    for (const [k, v] of Object.entries(b.config)) if ((v === null || v === "") && def.fields.find((x) => x.key === k)?.secret) delete secrets[k]
    const now = new Date().toISOString()
    const fields = { ...(a.secret_fields ?? {}) }
    for (const k of Object.keys(fields)) if (!(k in secrets)) delete fields[k]
    for (const [k, v] of Object.entries(sec)) fields[k] = { fingerprint: fingerprintOf(v), updated_at: now }
    const sealed = Object.keys(secrets).length ? seal(secrets, aadOf(tenantId, a.provider, a.mode)) : null
    Object.assign(patch, {
      config, secret_box: sealed?.box ?? null, secret_key_id: sealed?.key_id ?? null, secret_fields: fields,
      secrets_updated_at: Object.keys(sec).length ? new Date() : a.secrets_updated_at,
      status: complete(def, config, Object.keys(secrets)) ? "configured" : "draft", verified_at: null, enabled_at: null, last_error: null,
    })
    changed = Object.keys(b.config)
  }
  const u = await svc(c).updateMerchantPaymentAccounts({ id: a.id, ...patch })
  await event(c, a, changed.length ? (a.status === "enabled" ? "credentials_changed_disabled" : "credentials_changed") : "renamed", actor, { fields: changed })
  return view(u)
}

/**
 * Checks the stored credentials with the provider. Gateways whose integration is still planned cannot be
 * checked: the account stays "configured" and reports why.
 */
export async function verifyAccount(c: C, tenantId: string, id: string, actor: string) {
  const a = await own(c, tenantId, id)
  const def = providerOf(a.provider)!
  if (a.status === "draft") throw new FouladError("conflict", "Required fields are missing", { reason: "incomplete" })
  if (!["configured", "verified", "failed", "disabled", "enabled"].includes(a.status)) throw new FouladError("conflict", "This account cannot be verified now")
  if (def.integration !== "available" && def.implementation !== "implemented_pending_verification") {
    const u = await svc(c).updateMerchantPaymentAccounts({ id: a.id, last_error: "integration_not_available" })
    await event(c, a, "verify_skipped", actor, { reason: "integration_not_available" })
    return { verified: false, reason: "integration_not_available", message: `Sedra cannot connect to ${def.name} yet. Your credentials are stored securely and will be checked when the integration is available.`, account: view(u) }
  }
  const gw = gatewayOf(a.provider)
  if (gw) {
    // Real check with the provider (no money moves). Never echoes credentials.
    let r: { ok: boolean; message?: string }
    try {
      r = await gw.testConnection(credentialsOf(a), a.mode)
    } catch (e: any) {
      r = { ok: false, message: e?.name === "TimeoutError" ? `${def.name} did not answer` : `Could not reach ${def.name}` }
    }
    if (!r.ok) {
      const u = await svc(c).updateMerchantPaymentAccounts({ id: a.id, status: "failed", verified_at: null, last_error: r.message ?? "verification_failed" })
      await event(c, a, "verify_failed", actor, { message: r.message ?? null })
      return { verified: false, reason: "provider_rejected", message: r.message ?? `${def.name} did not accept these credentials`, account: view(u) }
    }
    const u = await svc(c).updateMerchantPaymentAccounts({ id: a.id, status: "verified", verified_at: new Date(), last_error: null })
    await event(c, a, "verified", actor, { message: r.message ?? null })
    return { verified: true, message: r.message ?? null, pending_verification: def.implementation === "implemented_pending_verification", account: view(u) }
  }
  const u = await svc(c).updateMerchantPaymentAccounts({ id: a.id, status: "verified", verified_at: new Date(), last_error: null })
  await event(c, a, "verified", actor)
  return { verified: true, account: view(u) }
}

export async function setEnabled(c: C, tenantId: string, id: string, actor: string, enabled: boolean, opts: { admin?: boolean; beforeChange?: (tenantId: string) => Promise<void> } = {}) {
  const a = await own(c, tenantId, id)
  const def = providerOf(a.provider)!
  if (enabled) {
    if (def.integration !== "available" && def.implementation !== "implemented_pending_verification") throw new FouladError("conflict", `${def.name} cannot process payments on Sedra yet`, { reason: "integration_not_available" })
    await assertLiveModeAllowed(c, tenantId, a.mode)
    // D18: a live account is enabled by Sedra (platform admin) after the provider verifies the business, never by the merchant.
    if (a.mode === "live" && !opts.admin) throw new FouladError("forbidden", "Live payments are turned on by Sedra after the provider verifies this business", { reason: "live_enable_admin_only" })
    if (!["verified", "disabled"].includes(a.status) || !a.verified_at) throw new FouladError("conflict", "Verify the account before enabling it", { reason: "not_verified" })
  }
  // Q1: the audit row is written first; if it fails, nothing changes.
  await opts.beforeChange?.(a.tenant_id)
  const u = await svc(c).updateMerchantPaymentAccounts({ id: a.id, status: enabled ? "enabled" : a.verified_at ? "disabled" : a.status, enabled_at: enabled ? new Date() : null })
  await event(c, a, enabled ? "enabled" : "disabled", actor)
  return view(u)
}

/** Deletes the stored credentials (the ciphertext is erased) and stops using the account. */
export async function removeAccount(c: C, tenantId: string, id: string, actor: string) {
  const a = await own(c, tenantId, id)
  await svc(c).updateMerchantPaymentAccounts({ id: a.id, status: "removed", secret_box: null, secret_key_id: null, secret_fields: {}, enabled_at: null })
  await event(c, a, "removed", actor)
  return { id: a.id, removed: true }
}

export async function accountEvents(c: C, tenantId: string, id: string) {
  await own(c, tenantId, id)
  const rows = await svc(c).listMerchantPaymentEvents({ tenant_id: tenantId, account_id: id }, { take: 100, order: { created_at: "DESC" } })
  return rows.map((e: any) => ({ kind: e.kind, actor: e.actor, detail: sanitizeDetail(e.detail ?? null), created_at: e.created_at }))
}

/**
 * Payment providers a storefront of this business may offer. A test business offers the platform sandbox and its
 * enabled sandbox accounts (never live ones, S4). A real business offers its enabled live accounts only: sandbox
 * methods (pp_sedra_sandbox and gateway sandbox accounts) are left out, and a payment session with one is refused
 * server-side (assertSandboxProviderAllowed). Listing only: an unreadable business quietly offers sandbox only (the
 * payment session itself fails closed).
 */
export async function storefrontProviders(c: C, tenantId: string) {
  const enabled = await svc(c).listMerchantPaymentAccounts({ tenant_id: tenantId, status: "enabled" }, { take: 20 })
  const kind = await businessKind(c, tenantId).catch(() => "unknown" as const)
  const sandbox = kind !== "real"
  const live = kind === "real"
  const out: { id: string; provider: string; name: string; mode: string }[] = sandbox ? [{ id: "pp_sedra_sandbox", provider: "sedra_sandbox", name: "Sedra sandbox", mode: "sandbox" }] : []
  for (const a of enabled) {
    if (a.mode === "sandbox" ? !sandbox : !live) continue
    const def = providerOf(a.provider)
    const pid = def?.medusa_provider_ids?.[a.mode as "sandbox" | "live"] ?? def?.medusa_provider_id
    // Providers whose checkout is blocked (BENEFIT until server-side confirmation exists) are never offered.
    if (pid && !checkoutBlockedFor(def, a.mode)) out.push({ id: pid, provider: def!.id, name: a.display_name || def!.name, mode: a.mode })
  }
  return out
}

const TENANT_COLLECTIONS = `
  select opc.payment_collection_id as pc, 'order' as source, opc.order_id as ref
    from order_payment_collection opc
    join "order" o on o.id = opc.order_id and o.deleted_at is null
    join foulad_tenant_foulad_tenant_sales_channel_sales_channel l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null
   where opc.deleted_at is null and l.foulad_tenant_id = ?
  union all
  select b.payment_collection_id, 'booking', b.id from foulad_booking b
   where b.tenant_id = ? and b.payment_collection_id is not null and b.deleted_at is null`

/**
 * The business's own payment ledger (customer payments it received through its storefronts and bookings).
 * This is MERCHANT money; it is never counted as Sedra revenue.
 */
export async function merchantTransactions(c: C, tenantId: string, o: { from: Date; to: Date; limit: number; before?: Date }) {
  const k = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await k.raw(
    `with cols as (${TENANT_COLLECTIONS})
     select p.id, cols.source, cols.ref, p.provider_id, p.currency_code, p.amount::text as amount, p.created_at, p.captured_at, p.canceled_at,
            coalesce((select sum(x.amount) from capture x where x.payment_id = p.id and x.deleted_at is null), 0)::text as captured,
            coalesce((select sum(r.amount) from refund r where r.payment_id = p.id and r.deleted_at is null and r.status <> 'failed'), 0)::text as refunded
       from payment p join cols on cols.pc = p.payment_collection_id
      where p.deleted_at is null and p.created_at >= ? and p.created_at < ? ${o.before ? "and p.created_at < ?" : ""}
      order by p.created_at desc limit ?`,
    [tenantId, tenantId, o.from.toISOString(), o.to.toISOString(), ...(o.before ? [o.before.toISOString()] : []), o.limit + 1]
  )
  const items = rows.slice(0, o.limit).map((r: any) => ({
    id: r.id, source: r.source, reference_id: r.ref, provider_id: r.provider_id, mode: String(r.provider_id).includes("sandbox") ? "sandbox" : "live",
    currency_code: r.currency_code, amount: fmtMoney(r.amount, r.currency_code), captured: fmtMoney(r.captured, r.currency_code), refunded: fmtMoney(r.refunded, r.currency_code),
    status: r.canceled_at ? "canceled" : MathBN.gt(r.refunded, 0) && MathBN.gte(r.refunded, r.captured) ? "refunded" : MathBN.gt(r.refunded, 0) ? "partially_refunded" : MathBN.gt(r.captured, 0) ? "captured" : "authorized",
    created_at: r.created_at, captured_at: r.captured_at,
  }))
  return { items, next_cursor: rows.length > o.limit ? Buffer.from(new Date(items[items.length - 1].created_at).toISOString()).toString("base64url") : null }
}

export async function merchantPaymentSummary(c: C, tenantId: string, o: { from: Date; to: Date }) {
  const k = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await k.raw(
    `with cols as (${TENANT_COLLECTIONS}),
          pays as (
            select p.id, p.provider_id, p.currency_code, p.amount,
                   coalesce((select sum(x.amount) from capture x where x.payment_id = p.id and x.deleted_at is null), 0) as captured,
                   coalesce((select sum(r.amount) from refund r where r.payment_id = p.id and r.deleted_at is null and r.status <> 'failed'), 0) as refunded
              from payment p join cols on cols.pc = p.payment_collection_id
             where p.deleted_at is null and p.canceled_at is null and p.created_at >= ? and p.created_at < ?)
     select currency_code, provider_id, count(*)::int as payments, sum(amount)::text as authorized, sum(captured)::text as captured, sum(refunded)::text as refunded
       from pays group by 1, 2 order by 1, 2`,
    [tenantId, tenantId, o.from.toISOString(), o.to.toISOString()]
  )
  return {
    period: { from: o.from.toISOString(), to: o.to.toISOString() },
    description: "Customer payments received by this business through Sedra. Merchant money; not Sedra revenue. Sandbox payments are test data.",
    by_currency_and_provider: rows.map((r: any) => ({
      currency_code: r.currency_code, provider_id: r.provider_id, mode: String(r.provider_id).includes("sandbox") ? "sandbox" : "live", payments: r.payments,
      authorized: fmtMoney(r.authorized, r.currency_code), captured: fmtMoney(r.captured, r.currency_code), refunded: fmtMoney(r.refunded, r.currency_code),
      net: fmtMoney(MathBN.sub(r.captured, r.refunded), r.currency_code),
    })),
  }
}

export const providerCatalogIds = () => PROVIDERS.map((p) => p.id)

/**
 * Platform admin: enables a verified LIVE account (D18). Needs the live allowlist (switch and tenant id) and a configured
 * cap. Idempotent: an already enabled account is returned unchanged. Returns the tenant for the caller's audit row.
 */
export async function adminEnableLiveAccount(c: C, id: string, actor: string, reason: string, beforeChange?: (tenantId: string) => Promise<void>) {
  const [a] = await svc(c).listMerchantPaymentAccounts({ id }, { take: 1 })
  if (!a || a.status === "removed") throw new FouladError("not_found", "Payment account not found")
  if (a.mode !== "live") throw new FouladError("conflict", "Only live accounts are enabled here", { reason: "not_live_account" })
  if (a.status === "enabled") return { tenant_id: a.tenant_id as string, already_enabled: true, account: view(a) }
  if (liveCapMinor("bhd") === null) throw new FouladError("forbidden", "Live payments are not available: no valid live amount cap is configured", { reason: "live_cap_not_configured" })
  const account = await setEnabled(c, a.tenant_id, id, actor, true, { admin: true, beforeChange })
  await event(c, a, "live_enabled", actor, { reason })
  return { tenant_id: a.tenant_id as string, already_enabled: false, account }
}

/** Platform admin: disables any account. Never blocked by the live gates (switching off must always work). */
export async function adminDisableAccount(c: C, id: string, actor: string, reason: string, beforeChange?: (tenantId: string) => Promise<void>) {
  const [a] = await svc(c).listMerchantPaymentAccounts({ id }, { take: 1 })
  if (!a || a.status === "removed") throw new FouladError("not_found", "Payment account not found")
  if (a.status !== "enabled") return { tenant_id: a.tenant_id as string, already_disabled: true, account: view(a) }
  const account = await setEnabled(c, a.tenant_id, id, actor, false, { admin: true, beforeChange })
  await event(c, a, "admin_disabled", actor, { reason })
  return { tenant_id: a.tenant_id as string, already_disabled: false, account }
}
