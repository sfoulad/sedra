import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { MERCHANT_PAYMENTS_MODULE } from "../../modules/merchant-payments"
import { WEBSITE_MODULE } from "../../modules/website"
import { TENANT_MODULE } from "../../modules/tenant"
import { open } from "./secret-box"
import { FouladError } from "./errors"
import { type Mode, sanitizeDetail, sha256 } from "./gateways"
import { isLocalDevelopment } from "./runtime-env"
import { SERVING_FILTER } from "./custom-domain-policy"

/**
 * Glue between Medusa payment sessions and a merchant's own gateway account. The business is always derived on
 * the server from the payment session (cart or booking -> sales channel -> business), never from client input.
 */
type C = any
export const PUBLIC_API = () => (process.env.SEDRA_PUBLIC_API_URL || "https://api.sedra.one").replace(/\/$/, "")
export const MODULE_PROVIDER_ID = "sedra"
export const medusaProviderId = (gateway: string, mode: Mode) => `pp_${gateway}${mode === "sandbox" ? "-sandbox" : ""}_${MODULE_PROVIDER_ID}`
export const liveAllowed = () => process.env.SEDRA_LIVE_PAYMENTS_ENABLED === "1"
const aadOf = (tenantId: string, provider: string, mode: string) => `sedra-mpa:${tenantId}:${provider}:${mode}`

export async function tenantOfSession(c: C, sessionId: string): Promise<string> {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select coalesce(
        (select l.foulad_tenant_id from cart_payment_collection cpc join cart ca on ca.id = cpc.cart_id
           join foulad_tenant_foulad_tenant_sales_channel_sales_channel l on l.sales_channel_id = ca.sales_channel_id and l.deleted_at is null
          where cpc.payment_collection_id = ps.payment_collection_id and cpc.deleted_at is null limit 1),
        (select b.tenant_id from foulad_booking b where b.payment_collection_id = ps.payment_collection_id and b.deleted_at is null limit 1),
        (select l.foulad_tenant_id from order_payment_collection opc join "order" o on o.id = opc.order_id
           join foulad_tenant_foulad_tenant_sales_channel_sales_channel l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null
          where opc.payment_collection_id = ps.payment_collection_id and opc.deleted_at is null limit 1)
      ) as tenant_id
       from payment_session ps where ps.id = ?`, [sessionId])
  const id = rows[0]?.tenant_id
  if (!id) throw new FouladError("not_found", "This payment does not belong to a Sedra business")
  return id
}

export async function enabledAccount(c: C, tenantId: string, gateway: string, mode: Mode) {
  const [a] = await c.resolve(MERCHANT_PAYMENTS_MODULE).listMerchantPaymentAccounts({ tenant_id: tenantId, provider: gateway, mode, status: "enabled" }, { take: 1 })
  if (!a) throw new FouladError("conflict", "This business has not enabled this payment method", { reason: "account_not_enabled" })
  return a
}

export async function accountById(c: C, id: string) {
  const [a] = await c.resolve(MERCHANT_PAYMENTS_MODULE).listMerchantPaymentAccounts({ id }, { take: 1 })
  if (!a || a.status === "removed") throw new FouladError("not_found", "Payment account not found")
  return a
}

/** Decrypted credentials (public config + secrets). Never logged, never returned by any API. */
export function credentialsOf(a: any): Record<string, string> {
  const secrets = a.secret_box ? open(a.secret_box, a.secret_key_id, aadOf(a.tenant_id, a.provider, a.mode)) : {}
  return { ...(a.config ?? {}), ...secrets }
}

/** Return URLs must point back to this business's own storefront (sedra.one, a Sedra subdomain or its domains). */
export async function assertReturnUrl(c: C, tenantId: string, raw: unknown) {
  let u: URL
  try {
    u = new URL(String(raw ?? ""))
  } catch {
    throw new FouladError("invalid_input", "return_url is required", { reason: "return_url" })
  }
  const localOk = isLocalDevelopment() && ["localhost", "127.0.0.1"].includes(u.hostname)
  if (u.protocol !== "https:" && !localOk) throw new FouladError("invalid_input", "return_url must use https", { reason: "return_url" })
  if (localOk || u.hostname === "sedra.one" || u.hostname.endsWith(".sedra.one")) return u.toString()
  const own = await c.resolve(WEBSITE_MODULE).listDomains({ tenant_id: tenantId, hostname: u.hostname, ...SERVING_FILTER }, { take: 1 })
  if (!own.length) throw new FouladError("invalid_input", "return_url must be on this business's website", { reason: "return_url" })
  return u.toString()
}

/** Parameters a provider may send back on the shopper's return (allow-list; never card data). */
const RETURN_PARAMS = ["tap_id", "resultIndicator", "sessionVersion", "trandata", "paymentid", "PaymentID", "Error", "ErrorText"]
export function returnParams(src: Record<string, unknown>) {
  const params: Record<string, string> = {}
  for (const k of RETURN_PARAMS) if (typeof src[k] === "string" && (src[k] as string).length <= 8192) params[k] = src[k] as string
  return params
}
/** Same parameters, same key (order-independent): used to record a repeated return once. */
export const returnKey = (params: Record<string, string>) => sha256(JSON.stringify(Object.keys(params).sort().map((k) => [k, params[k]])))

/** Audit events of one payment session (newest first), looked up by session id rather than a recent window. */
export async function sessionEvents(c: C, tenantId: string, accountId: string, sessionId: string, kinds: string[], limit = 20): Promise<Array<{ kind: string; detail: any; created_at: Date }>> {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select kind, detail, created_at from foulad_merchant_payment_event
      where tenant_id = ? and account_id = ? and deleted_at is null and detail->>'session_id' = ? and kind in (${kinds.map(() => "?").join(", ")})
      order by created_at desc limit ?`, [tenantId, accountId, sessionId, ...kinds, limit])
  return rows
}

/** What the provider sent back when the shopper returned (stored by the return route; never card data). */
export async function lastReturn(c: C, tenantId: string, accountId: string, sessionId: string): Promise<Record<string, string> | undefined> {
  const [e] = await sessionEvents(c, tenantId, accountId, sessionId, ["gateway_return"], 1)
  return e?.detail?.params
}

const isUniqueViolation = (e: any) => e?.code === "23505" || e?.cause?.code === "23505" || /duplicate key|unique constraint/i.test(String(e?.message ?? ""))

/** Every gateway event is sanitized: secret-looking keys are dropped and credential-like text is redacted. */
export async function recordEvent(c: C, a: any, kind: string, detail: Record<string, unknown>) {
  await c.resolve(MERCHANT_PAYMENTS_MODULE).createMerchantPaymentEvents({ tenant_id: a.tenant_id, account_id: a.id, kind, actor: "system:gateway", detail: sanitizeDetail(detail) })
}

/**
 * Records an event only once per session and dedupe key (duplicate returns, webhook redeliveries, repeated status
 * checks with the same outcome). Returns false when it was already recorded.
 */
export async function recordEventOnce(c: C, a: any, kind: string, detail: Record<string, unknown> & { session_id: string }, dedupeKey: string) {
  const seen = await sessionEvents(c, a.tenant_id, a.id, detail.session_id, [kind], 50)
  if (seen.some((e) => e.detail?.dedupe_key === dedupeKey)) return false
  try {
    await recordEvent(c, a, kind, { ...detail, dedupe_key: dedupeKey })
  } catch (e: any) {
    // A concurrent request recorded it first (unique index IDX_foulad_merchant_payment_event_dedupe_unique).
    if (isUniqueViolation(e)) return false
    throw e
  }
  return true
}

export async function sessionOf(c: C, sessionId: string) {
  const [s] = await c.resolve(Modules.PAYMENT).listPaymentSessions({ id: sessionId }, { take: 1 })
  return s ?? null
}

export async function tenantName(c: C, tenantId: string) {
  return (await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)).name as string
}
