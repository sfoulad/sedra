import { BILLING_MODULE } from "../../../modules/billing"
import { PUBLIC_API } from "../gateway-runtime"
import { ensureAccount } from "../billing"
import { FouladError } from "../errors"
import type { Actor } from "../authz"
import { isQaScopedBusiness } from "../qa-scope"
import { advanceLocked, withTenantLock } from "./service"
import { reconcilePendingRefunds, tapReasonOf } from "./refunds"
import { assertTapUsable, probeChargeIdempotency, probeRefundIdempotency } from "./tap-billing"
import { reconcileHostedCharges, renewTapAccountLocked } from "./tap-flow"

/**
 * QA time control for the subscription acceptance suite (docs/contracts/subscriptions.md "QA time control"). Renewals, retries
 * and grace need time to pass; this runs the daily job's work for ONE business at a supplied `now` and nothing else.
 *
 * Allowed only when ALL of these hold, otherwise 403 `qa_only`:
 *  - the business is a QA test business in the authoritative sense of qa-scope.ts `isQaScopedBusiness`: `settings.test_business`
 *    AND a permanent QA fixture (qa-shop, qa-market, ...) or created for QA on purpose (`settings.qa_created`, QA onboarding).
 *    Neither a `qa-` handle alone (a naming lookalike is production, see production-metrics) nor a bare `test_business` flag
 *    (set on real businesses before) is enough: this endpoint must never move a real business's clock;
 *  - its billing account is in sandbox mode;
 *  - the caller is that business's owner in a QA session, or a platform administrator.
 * Unknown businesses get the same answer as refused ones.
 */
const qaOnly = (why: string) => new FouladError("forbidden", "This is available only for QA test businesses in sandbox mode", { reason: "qa_only", check: why })

export const isQaTestBusiness = (t: { id?: string | null; handle?: string | null; settings?: unknown } | null | undefined) => !!t && isQaScopedBusiness(t)

/**
 * The QA clock's business guard: the caller is a platform administrator, or this business's CURRENT owner in a QA session,
 * and the business is a QA test business. Throws 403 `qa_only` otherwise. Every caller of the clock goes through it.
 */
export function assertQaClockAllowedIn(actor: Actor, tenant: { id: string; handle?: string | null; settings?: unknown } | null): asserts tenant is { id: string; handle?: string | null; settings?: unknown } {
  if (!tenant) throw qaOnly("business")
  const admin = actor.platformRole === true || actor.platformAdmin === true
  const qaOwner = actor.qaSession === true && actor.memberships?.[tenant.id] === "owner"
  if (!admin && !qaOwner) throw qaOnly("caller")
  if (!isQaTestBusiness(tenant)) throw qaOnly("business")
}

export async function qaAdvanceBusiness(c: any, actor: Actor, tenant: { id: string; handle?: string | null; settings?: unknown } | null, now: Date) {
  assertQaClockAllowedIn(actor, tenant)
  const account = await ensureAccount(c, tenant.id)
  if (account.mode !== "sandbox") throw qaOnly("mode")
  const tenantId = tenant.id
  // Exactly the daily job's steps (service.ts advanceSubscriptions), for this one business.
  const reconciled = await reconcileHostedCharges(c, now, tenantId)
  const refunds = await reconcilePendingRefunds(c, now, tenantId)
  const managed = !!account.provider && ["trialing", "active", "past_due"].includes(account.status)
  const done = managed
    ? await withTenantLock(c, tenantId, async () => {
        const tap = account.provider === "tap" ? await renewTapAccountLocked(c, tenantId, now) : { charged: false, failed: false }
        return { tap, adv: await advanceLocked(c, tenantId, now) }
      })
    : { tap: { charged: false, failed: false }, adv: { transitions: [] as string[] } }
  return { now: now.toISOString(), tenant_id: tenantId, managed, reconciled, refunds, charged: done.tap.charged, charge_failed: done.tap.failed, transitions: done.adv.transitions }
}

/**
 * QA ONLY (same guard as the clock): the evidence that Tap honours `reference.idempotent`, which Core's retry design depends on.
 *  - charges: the same hosted-charge request twice must give the same charge id;
 *  - refunds: if `refund_id` names a succeeded admin refund of this business, the same refund request is sent again and Tap must return the
 *    refund Core already holds (no second refund).
 * Sandbox Tap only (assertTapUsable refuses live). The answer carries ids only, never links or keys.
 */
export async function qaIdempotencyProbe(c: any, actor: Actor, tenant: { id: string; handle?: string | null; settings?: unknown } | null, input: { refund_id?: string }) {
  assertQaClockAllowedIn(actor, tenant)
  const account = await ensureAccount(c, tenant.id)
  if (account.mode !== "sandbox") throw qaOnly("mode")
  if (assertTapUsable().mode !== "sandbox") throw qaOnly("mode")
  const out: Record<string, unknown> = { tenant_id: tenant.id, charge: await probeChargeIdempotency(`qaprobe_${Date.now().toString(36)}`) }
  if (input.refund_id) {
    const row = (await c.resolve(BILLING_MODULE).listBillingRefunds({ id: input.refund_id, tenant_id: tenant.id }, { take: 1 }))[0]
    if (!row || row.source !== "admin" || row.status !== "succeeded" || !row.provider_refund_id) throw new FouladError("conflict", "The refund must be a succeeded admin refund of this business", { reason: "probe_refund_invalid" })
    const inv = (await c.resolve(BILLING_MODULE).listBillingInvoices({ id: row.invoice_id }, { take: 1 }))[0]
    out.refund = await probeRefundIdempotency({ charge_id: row.provider_charge_id, amount: row.amount, currency_code: row.currency_code, reason: row.reason, refund_id: row.id, tenant_id: row.tenant_id, invoice_id: row.invoice_id, webhook_url: `${PUBLIC_API()}/sedra/billing/webhooks/tap`, tap_reason: tapReasonOf(row, inv) }, row.provider_refund_id)
    // A second refund object means Tap did NOT honour the reference: that is real (sandbox) money returned twice, so it is recorded as an alert for review.
    if ((out.refund as any).verdict === "new_id") await require("./tap-flow").raiseAlert(c, `sub-probe-duplicate-refund:${row.id}:${(out.refund as any).tap_returned}`, tenant.id, "tap_ignored_idempotent_reference", { refund_id: row.id, ours: row.provider_refund_id, tap_returned: (out.refund as any).tap_returned })
  }
  return out
}
