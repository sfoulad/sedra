import { BILLING_MODULE } from "../../../modules/billing"
import { ERP_MODULE } from "../../../modules/erp"

/**
 * Why a ledger is being created, stated to ERP on POST /v1/provision (sedra-erp shared-database contract, PR 42:
 * `entitlement {basis, reference}`, 422 `entitlement_required` without it). Lazy provisioning: ERP creates nothing in the
 * shared database unless Core names a commercial entitlement or a first qualifying accounting activity.
 *
 *   paid_plan      the business pays for a plan that includes accounting (reference: its billing account id)
 *   opt_in         the business asked for accounting (`settings.erp_profile.auto_provision`, QA opt-in included)
 *   enterprise     an approved dedicated database (`settings.erp_profile.dedicated_database_ref`, set by a platform admin); ERP then never
 *                  places the business in a shared pool, and a business without this reference never gets it
 *   first_activity the first financial fact that created the ledger (reference: that fact's source id, e.g. an order id)
 *
 * Ids only: no names, amounts or customer data.
 */
export type ErpEntitlement = { basis: "paid_plan" | "opt_in" | "first_activity" | "enterprise"; reference: string }

/** Billing account states in which the business holds a paid plan (trialing included: the plan is granted until the trial ends). */
const PAID_STATES = new Set(["active", "trialing", "past_due"])

const settingsOf = (t: any) => {
  const s = t?.settings
  if (typeof s !== "string") return s ?? {}
  try { return JSON.parse(s) ?? {} } catch { return {} }
}
/** ERP accepts 1 to 120 characters without control characters. */
const ref = (v: unknown): string | null => {
  const s = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120) : ""
  return s ? s : null
}

/** Entitlement for a business's ledger, or null when Core can name none (then nothing is sent to ERP). Read-only. */
export async function ledgerEntitlement(c: any, tenant: any): Promise<ErpEntitlement | null> {
  const dedicated = ref(settingsOf(tenant)?.erp_profile?.dedicated_database_ref)
  if (dedicated) return { basis: "enterprise", reference: dedicated }
  const [account] = await c.resolve(BILLING_MODULE).listBillingAccounts({ tenant_id: tenant.id }, { take: 1 })
  if (account && PAID_STATES.has(String(account.status)) && account.plan_code && account.plan_code !== "none") {
    const { priceOf } = require("../billing")
    const plan = await require("../plans").resolvePlan(c, tenant)
    const paid = plan && (priceOf(plan, "monthly", account.currency_code ?? "bhd") || priceOf(plan, "yearly", account.currency_code ?? "bhd"))
    const r = ref(account.id)
    if (paid && Number(paid) > 0 && r) return { basis: "paid_plan", reference: r }
  }
  if (settingsOf(tenant)?.erp_profile?.auto_provision === true) {
    const r = ref(`settings.erp_profile.auto_provision:${tenant.id}`)
    if (r) return { basis: "opt_in", reference: r }
  }
  const [first] = await c.resolve(ERP_MODULE).listErpOutboxEvents({ tenant_id: tenant.id }, { take: 1, order: { created_at: "ASC" } })
  const r = ref(first?.source_id)
  if (r) return { basis: "first_activity", reference: r }
  return null
}
