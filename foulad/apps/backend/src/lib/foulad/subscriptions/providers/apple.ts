import { FouladError } from "../../errors"
import { assertChargingAllowed, isChargingLive } from "../charging-guard"
import type { Cycle, SubscriptionEvent, SubscriptionEventType } from "../types"
import type { BillingProvider } from "./types"
import { appleEnabled } from "../provider-pricing"
import { appAccountTokenToTenantId, tenantIdToAppAccountToken } from "./account-token"

/**
 * Apple In-App Purchase as a billing provider (App Store Server Notifications v2). Apple is the merchant of record:
 * it takes the payment and issues its own receipts, so `invoicing` is "provider".
 *
 * Nothing here calls Apple. A notification arrives as `{ signedPayload }`, a JWS; the injected `AppleVerifier`
 * verifies its signature and certificate chain and returns the decoded payload (production wires a verifier with
 * Apple's root certificates; tests inject a fake and carry no keys). Shapes below follow Apple's public
 * documentation (App Store Server Notifications v2, JWSTransactionDecodedPayload, JWSRenewalInfoDecodedPayload).
 */
export interface AppleVerifier {
  /** Verifies a JWS (signature and certificate chain) and returns its decoded payload. Throws when invalid. */
  verifyJws<T = unknown>(jws: string): Promise<T>
}

export interface AppleNotificationPayload {
  notificationType: string
  subtype?: string
  notificationUUID: string
  version?: string
  /** Milliseconds since the epoch. */
  signedDate: number
  data?: {
    environment?: "Sandbox" | "Production"
    bundleId?: string
    status?: number
    signedTransactionInfo?: string
    signedRenewalInfo?: string
  }
}
export interface AppleTransactionInfo {
  transactionId: string
  originalTransactionId: string
  productId: string
  appAccountToken?: string
  purchaseDate?: number
  expiresDate?: number
  environment?: "Sandbox" | "Production"
  revocationDate?: number
  type?: string
}
export interface AppleRenewalInfo {
  originalTransactionId?: string
  autoRenewProductId?: string
  /** 1 = renews, 0 = the customer turned auto renew off. */
  autoRenewStatus?: 0 | 1
  isInGracePeriod?: boolean
  gracePeriodExpiresDate?: number
}

export type AppleProductTable = Record<string, { plan_code: string; cycle: Cycle }>

/**
 * App Store product ids come from the commercial catalogue (`offer.provider_prices.apple.product_ids`, see
 * provider-pricing.ts `appleProductTable`), never from code. An adapter built without a table maps nothing: a product it does
 * not know is not applied to any plan.
 */
export const appleProductId = (plan_code: string, cycle: Cycle, table: AppleProductTable = {}): string | null =>
  Object.entries(table).find(([, v]) => v.plan_code === plan_code && v.cycle === cycle)?.[0] ?? null

/**
 * notificationType (+ subtype) -> the normalized event type. null = genuine but irrelevant to the subscription state
 * (price increase consent, consumption requests, test notifications, refund reversals): acknowledged and ignored.
 * AUTO_RENEW_ENABLED maps to `plan_changed` for the plan the customer already has: the lifecycle reads that as "keeps
 * the plan" and withdraws a pending cancel.
 */
export function mapAppleNotification(notificationType: string, subtype?: string): SubscriptionEventType | null {
  switch (notificationType) {
    case "SUBSCRIBED": return "purchased"
    case "DID_RENEW": return subtype === "BILLING_RECOVERY" ? "recovered" : "renewed"
    case "RENEWAL_EXTENDED":
    case "RENEWAL_EXTENSION": return "renewed"
    case "DID_FAIL_TO_RENEW": return "payment_failed"
    case "DID_CHANGE_RENEWAL_STATUS": return subtype === "AUTO_RENEW_DISABLED" ? "cancelled" : subtype === "AUTO_RENEW_ENABLED" ? "plan_changed" : null
    case "DID_CHANGE_RENEWAL_PREF": return "plan_changed"
    case "OFFER_REDEEMED": return subtype === "UPGRADE" || subtype === "DOWNGRADE" ? "plan_changed" : "purchased"
    case "EXPIRED":
    case "GRACE_PERIOD_EXPIRED": return "expired"
    case "REFUND":
    case "REVOKE": return "refunded"
    default: return null
  }
}

const iso = (ms: unknown) => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined)

export function createAppleProvider(opts: { products?: AppleProductTable } = {}): BillingProvider<AppleVerifier> {
  const products = opts.products ?? {}
  return {
    id: "apple",
    invoicing: "provider",
    chargingLive: () => isChargingLive(),

    startPurchase(account, plan, cycle, o = {}) {
      const environment = o.environment ?? "production"
      // Apple Production takes real money; Sandbox (TestFlight) never does.
      if (environment === "production") assertChargingAllowed("Apple production purchase")
      // Apple is optional and off until the owner enables it (and its prices and product ids are configured).
      if (!appleEnabled()) throw new FouladError("forbidden", "Apple In-App Purchase is not enabled", { reason: "provider_not_enabled", provider: "apple" })
      const product_id = appleProductId(plan.code, cycle, o.products ?? products)
      if (!product_id) throw new FouladError("conflict", `No App Store product for ${plan.code} (${cycle})`, { reason: "apple_product_not_configured" })
      return { kind: "storekit", product_id, app_account_token: tenantIdToAppAccountToken(account.tenant_id), environment }
    },

    async normalizeEvent(raw, verifier, ctx) {
      const signed = (raw as { signedPayload?: unknown } | null)?.signedPayload
      if (typeof signed !== "string" || !signed) throw new FouladError("invalid_input", "Missing signedPayload", { reason: "invalid_event" })
      const n = await verifier.verifyJws<AppleNotificationPayload>(signed)
      const type = mapAppleNotification(n.notificationType, n.subtype)
      const live = n.data?.environment === "Production"
      if (live) assertChargingAllowed("Apple production notification")
      if (!type) return null
      if (!n.notificationUUID || !n.data?.signedTransactionInfo) throw new FouladError("invalid_input", "Notification has no transaction", { reason: "invalid_event" })
      const tx = await verifier.verifyJws<AppleTransactionInfo>(n.data.signedTransactionInfo)
      const renewal = n.data.signedRenewalInfo ? await verifier.verifyJws<AppleRenewalInfo>(n.data.signedRenewalInfo) : undefined
      if (tx.environment === "Production" && !live) throw new FouladError("invalid_input", "Environment mismatch", { reason: "invalid_event" })

      // Which product the event is about: a downgrade or a no-subtype renewal preference change takes effect at the
      // next renewal, so it names the product Apple will renew with; everything else names the current transaction.
      const nextProduct = n.notificationType === "DID_CHANGE_RENEWAL_PREF" && n.subtype !== "UPGRADE" ? renewal?.autoRenewProductId ?? tx.productId : tx.productId
      const mapped = (ctx?.products ?? products)[nextProduct]
      const event: SubscriptionEvent = {
        provider: "apple",
        provider_event_id: n.notificationUUID,
        provider_subscription_id: tx.originalTransactionId,
        type,
        occurred_at: iso(n.signedDate) ?? new Date().toISOString(),
        live,
        ...(appAccountTokenToTenantId(tx.appAccountToken) ? { tenant_id: appAccountTokenToTenantId(tx.appAccountToken)! } : {}),
        ...(mapped ? { plan_code: mapped.plan_code, cycle: mapped.cycle } : {}),
        ...(iso(tx.expiresDate) && type !== "plan_changed" && type !== "cancelled" ? { period_end: iso(tx.expiresDate) } : {}),
      }
      return event
    },
  }
}

export const appleProvider = createAppleProvider()
