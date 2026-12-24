import { Modules } from "@medusajs/framework/utils"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { TENANT_MODULE } from "../../../modules/tenant"
import { MARKETPLACE_MODULE } from "../../../modules/marketplace"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import type { Actor } from "../../../lib/foulad/authz"
import { actorPermissions } from "../../../lib/foulad/permissions"
import { isTestBusiness } from "../../../lib/foulad/test-business"
import { userEmailProven } from "../../../lib/foulad/app-auth"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { getPolicy, phoneRequiredForMerchantAccess, phoneRequiredToCreate } from "../../../lib/foulad/onboarding/policy"
import { activePhone, phoneView } from "../../../lib/foulad/onboarding/phone"
import { commercialState } from "../../../lib/foulad/onboarding/verification"
import { applicationView, currentApplication, eligibility } from "../../../lib/foulad/onboarding/provisioning"
import { pendingApplicationsSplit } from "../../../lib/foulad/production-metrics"
import { visiblePendingApprovalsByBusiness } from "../../../lib/foulad/qa-visibility"
import { hasLinkedShopperAccount } from "../../../lib/foulad/account-deletion-policy"
import { contextLabel, inboxContext } from "../../../lib/foulad/notification-scope"

/**
 * What the app should show for this person: super admin, merchant/vendor seats, or the waiting-list flow.
 * P0 2026-12-05: `businesses` (the merchant business switcher) lists only businesses where the person holds a
 * membership, platform administrators included; the platform-wide business list is GET /sedra/app/admin/tenants.
 * `pending_approvals` counts the active business (`tenant` query, or the only membership); per-business counts are on
 * each business. Platform administrator status shows as is_super_admin/experience and grants no merchant access.
 */
export async function describeAccess(container: any, actor: Actor, o: { tenant?: string } = {}) {
  // Merchant View hides platform status (the switch in the apps); membership answers are unchanged.
  const platformRole = (actor.platformAdmin || actor.platformRole === true) && actor.merchantView !== true
  const users = container.resolve(Modules.USER)
  const tenants = container.resolve(TENANT_MODULE)
  const mk = container.resolve(MARKETPLACE_MODULE)
  const access = container.resolve(APP_ACCESS_MODULE)
  const gov = container.resolve(AGENT_GOVERNANCE_MODULE)
  const [u] = await users.listUsers({ id: actor.id }, { take: 1 })
  const tenantIds = Object.keys(actor.memberships)
  const rows = !tenantIds.length ? [] : await tenants.listTenants({ id: tenantIds }, { take: 200, order: { name: "ASC" } })
  const pendingBy = await visiblePendingApprovalsByBusiness(container, actor)
  const vendorIds = Object.values(actor.vendorScopes ?? {})
  const vendors = vendorIds.length ? await mk.listVendors({ id: vendorIds }) : []
  const businesses = rows.map((t: any) => {
    const vid = actor.vendorScopes?.[t.id] ?? null
    const v = vendors.find((x: any) => x.id === vid)
    return {
      tenant_id: t.id, handle: t.handle, name: t.name, mode: t.mode, status: t.status, is_test_business: isTestBusiness(t), currency_code: t.default_currency_code,
      role: actor.memberships[t.id],
      pending_approvals: pendingBy[t.id] ?? 0,
      vendor: v ? { id: v.id, name: v.name, name_ar: v.name_ar, status: v.status } : null,
      primary_color: t.theme?.colors?.primary ?? null,
      // Additive (2026-12-02): my effective business permissions (payments.record, payments.confirm, ...), so the app can hide actions I cannot use.
      permissions: actorPermissions(actor, t),
    }
  })
  const [app] = await access.listVendorApplications({ applicant_user_id: actor.id }, { take: 1, order: { created_at: "DESC" } })
  // The badge equals what GET /approvals lists for this person: test-business approvals only for QA sessions.
  const active = inboxContext(actor, o.tenant)
  const pending = active.kind === "business" ? pendingBy[active.tenantId] ?? 0 : 0
  const applicationsPending = platformRole ? (await pendingApplicationsSplit(container)).production.pending : 0
  const status = platformRole || businesses.length ? "active" : app?.status === "pending" ? "application_pending" : app?.status === "rejected" ? "application_rejected" : "no_access"
  // Additive (2026-11-29): account routing for onboarding, phone verification and business verification.
  const routing = await accountRouting(container, actor, businesses, app, u)
  return {
    routing,
    user: { id: actor.id, name: [u?.first_name, u?.last_name].filter(Boolean).join(" ") || null, email: /@users\.(sedra|foulad-os)\.invalid$/.test(u?.email ?? "") ? null : u?.email ?? null },
    status,
    is_super_admin: platformRole,
    experience: platformRole ? "super_admin" : businesses.length ? "merchant" : "applicant",
    businesses,
    application: app ? { id: app.id, kind: app.kind, business_name: app.business_name, status: app.status, created_at: app.created_at, decision_note: app.decision_note } : null,
    pending_approvals: pending,
    business_context: contextLabel(active),
    pending_applications: platformRole ? applicationsPending : undefined,
    // Additive: whether a shopper account is linked to this person (same value as GET /me/delete-preview).
    linked_shopper_account: await hasLinkedShopperAccount(container, actor.id),
  }
}

const PENDING_VERIFICATION = new Set(["submitted", "under_review", "info_required"])

/**
 * Where the app should take this person next. route values: platform_admin, merchant (one business),
 * choose_business (several), verify_phone, pending_invitation, onboarding (eligible to create a business),
 * onboarding_resume (a saved registration), invitation_required, application_pending, not_eligible.
 * Never a dead end: an account without a business is routed to onboarding or told exactly what is missing.
 */
async function accountRouting(container: any, actor: Actor, businesses: any[], legacyApp: any, user: any) {
  const policy = await getPolicy(container)
  const phone = await activePhone(container, actor.id)
  const access = container.resolve(APP_ACCESS_MODULE)
  // Pending invitations (business names, roles) are shown only for an email proven to Sedra (see userEmailProven).
  const email = await userEmailProven(container, user)
  const invites = email ? await access.listInvitations({ email, status: "pending" }, { take: 20 }) : []
  const live = invites.filter((i: any) => new Date(i.expires_at).getTime() > Date.now())
  const inviteTenants = live.length ? await container.resolve(TENANT_MODULE).listTenants({ id: live.map((i: any) => i.tenant_id) }, { take: live.length }) : []
  const pending_invitations = live.map((i: any) => ({ id: i.id, tenant_id: i.tenant_id, business_name: inviteTenants.find((t: any) => t.id === i.tenant_id)?.name ?? null, role: i.role, expires_at: i.expires_at }))
  const ids = businesses.map((b) => b.tenant_id)
  const vers = ids.length && ids.length <= 200 ? await container.resolve(ONBOARDING_MODULE).listBusinessVerifications({ tenant_id: ids }, { take: ids.length }) : []
  for (const b of businesses) {
    const v = vers.find((x: any) => x.tenant_id === b.tenant_id)
    b.verification_status = v?.status ?? "not_started"
    if (businesses.length <= 25) {
      const st = await commercialState(container, b.tenant_id).catch(() => null)
      b.can_transact = st?.can_transact ?? null
      b.commercial_reason = st?.reason ?? null
    }
  }
  const app = await currentApplication(container, actor.id)
  const phoneRequiredForMerchant = phoneRequiredForMerchantAccess(policy)
  const base = {
    phone: phoneView(phone),
    phone_required: { create_business: phoneRequiredToCreate(policy), merchant_access: phoneRequiredForMerchant },
    registration_mode: policy.registration_mode,
    pending_invitations,
    onboarding: app ? applicationView(app) : null,
    pending_verification: businesses.filter((b) => PENDING_VERIFICATION.has(b.verification_status)).map((b) => ({ tenant_id: b.tenant_id, status: b.verification_status })),
    incomplete_onboarding: !!app,
  }
  if ((actor.platformAdmin || actor.platformRole === true) && actor.merchantView !== true) return { ...base, route: "platform_admin", reasons: [] as string[], eligibility: null }
  if (businesses.length) {
    if (phoneRequiredForMerchant && !phone) return { ...base, route: "verify_phone", reasons: ["phone_verification_required"], eligibility: null }
    return { ...base, route: businesses.length > 1 ? "choose_business" : "merchant", reasons: [] as string[], eligibility: null }
  }
  if (pending_invitations.length) return { ...base, route: "pending_invitation", reasons: [] as string[], eligibility: null }
  const el = await eligibility(container, actor)
  if (app) return { ...base, route: "onboarding_resume", reasons: el.reasons, eligibility: el }
  if (legacyApp?.status === "pending") return { ...base, route: "application_pending", reasons: [] as string[], eligibility: el }
  const route = el.eligible ? "onboarding"
    : el.reasons.includes("phone_verification_required") ? "verify_phone"
      : el.reasons.includes("registration_invitation_required") ? "invitation_required"
        : "not_eligible"
  return { ...base, route, reasons: el.reasons, eligibility: el }
}
