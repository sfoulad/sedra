import { activateOwnedTenant, createUserSeat, PENDING_OWNER, provisionCompleting, suspendIfOwnerless, withTenantOwnerLock } from "../tenant-owner-lock"
import { assertCustomerTokenCurrent } from "../customer-auth"
import { errorClass, stableError } from "../safe-error"
import { assertAccountActive } from "../account-deleted"
import crypto from "crypto"
import { userEmailProven } from "../app-auth"
import { z } from "zod"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { TENANT_MODULE } from "../../../modules/tenant"
import { BUSINESS_MODULE } from "../../../modules/business"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { FouladError } from "../errors"
import { provisionTenant } from "../provision"
import { ensureAccount, priceOf } from "../billing"
import { classOf } from "../entitlement-catalog"
import { INDUSTRIES, invalidateModuleGate, moduleStates } from "../business-modules"
import { isTestBusiness } from "../test-business"
import { hashInviteCode } from "../invites"
import { notifyUsers } from "../push"
import type { Actor } from "../authz"
import { countryOf, getPolicy, phoneRequiredToCreate, publicCountries, type Policy } from "./policy"
import { activePhone, FICTIONAL_TEST_NUMBER, phoneView } from "./phone"
import { isTestEmail } from "../test-accounts"
import { TenantScope } from "../scope"
import { lookupRegistration } from "./business-registry"
import { consumeInvitation, expireInvitation, invitationEvent } from "./invitations"
import { commercialState, verificationOf } from "./verification"
import { websiteUrl } from "../website-address"
import { isReservedBusinessHandle } from "../reserved-handles"
import { isProductionRuntime } from "../runtime-env"

/**
 * Self-service merchant registration: a resumable draft, an eligibility answer with stable reason codes, and
 * idempotent provisioning of a complete business on the approved free plan (no card, no Platform Admin approval).
 * Every provisioning step is idempotent, so a failed or timed-out attempt is safely retried with the same key.
 */
type C = any
const svc = (c: C) => c.resolve(ONBOARDING_MODULE)
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")
const settingsOf = (t: any) => (typeof t?.settings === "string" ? JSON.parse(t.settings) : t?.settings) ?? {}
export const TERMS_VERSION = "2026-11-29"
const STALE_MS = 2 * 60_000

export const DraftData = z.object({
  personal: z.object({ first_name: z.string().trim().min(1).max(60).optional(), last_name: z.string().trim().max(60).optional() }).strict().optional(),
  business: z.object({
    name: z.string().trim().min(2).max(120).optional(),
    name_ar: z.string().trim().max(120).optional(),
    industry: z.enum(INDUSTRIES).optional(),
    country: z.string().regex(/^[a-z]{2}$/).optional(),
    currency_code: z.string().regex(/^[a-z]{3}$/).optional(),
    timezone: z.string().max(60).optional(),
    default_locale: z.enum(["en", "ar"]).optional(),
    activities: z.array(z.string().regex(/^[a-z0-9_]{2,40}$/)).max(10).optional(),
    licence_type: z.string().max(40).optional(),
    registration_number: z.string().max(30).optional(),
    branch_number: z.string().max(4).optional(),
  }).strict().optional(),
  step: z.string().max(40).optional(),
}).strict()
export type DraftDataT = z.infer<typeof DraftData>

/* ---------------------------------------------------------------- eligibility */

/**
 * The merchant Free plan for self-service registration. It must be configured explicitly (policy free_plan_code)
 * and be an active COMMERCIAL plan without prices. The development, sandbox and internal test plans (including the
 * catalog default) are never used for public registration.
 */
async function freePlan(c: C, policy: Policy, qa = false) {
  if (qa) {
    // Production QA: reserved test identities get the INTERNAL-TEST plan, never the commercial Free plan.
    if (!policy.qa_plan_code) return { plan: null, problem: "qa_plan_not_configured" as const }
    const [p] = await c.resolve(BUSINESS_MODULE).listPlans({ code: policy.qa_plan_code, status: "active" }, { take: 1, order: { version: "DESC" } })
    if (!p) return { plan: null, problem: "qa_plan_not_configured" as const }
    if (classOf(p) !== "internal_test") return { plan: p, problem: "qa_plan_not_internal_test" as const }
    return { plan: p, problem: null }
  }
  if (!policy.free_plan_code) return { plan: null, problem: "free_plan_not_configured" as const }
  const b = c.resolve(BUSINESS_MODULE)
  const [plan] = await b.listPlans({ code: policy.free_plan_code, status: "active" }, { take: 1, order: { version: "DESC" } })
  if (!plan) return { plan: null, problem: "free_plan_not_configured" as const }
  if (classOf(plan) !== "commercial") return { plan, problem: "free_plan_not_commercial" as const }
  // A configured price of zero (Start: "0.000") is free.
  const priced = Object.keys(plan.prices ?? {}).some((cur) => Number(priceOf(plan, "monthly", cur) ?? 0) > 0 || Number(priceOf(plan, "yearly", cur) ?? 0) > 0)
  return priced ? { plan, problem: "free_plan_not_free" as const } : { plan, problem: null }
}

async function ownedBusinesses(c: C, userId: string) {
  const tenants = c.resolve(TENANT_MODULE)
  const ms = await tenants.listTenantMembers({ actor_type: "user", actor_id: userId, role: "owner" }, { take: 500 })
  const ids = ms.filter((m: any) => !m.vendor_id).map((m: any) => m.tenant_id)
  return ids.length ? tenants.listTenants({ id: ids }, { take: ids.length }) : []
}

/**
 * Reserved test identity: a reserved test email (*.test, example.com, …), or, outside production only, a fictional
 * +1 NXX 555-01XX number. In production a fictional number alone does not make a test identity (Guardian G245-1):
 * with public registration anyone who learns a configured test number could otherwise reach the internal QA plan.
 * Production QA identities use a reserved test email or a QA session (actor.qaSession).
 */
export async function isTestIdentity(c: C, userId: string, env: Record<string, string | undefined> = process.env) {
  const [me] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  if (isTestEmail(String(me?.email ?? ""))) return true
  return !isProductionRuntime(env) && FICTIONAL_TEST_NUMBER.test((await activePhone(c, userId))?.phone_e164 ?? "")
}

/**
 * The account's verified phone for registration. In production a fictional test number counts as no phone unless the
 * request is a QA session (G245-1), so it neither satisfies a phone requirement nor replaces the email proof.
 */
export async function registrationPhone(c: C, actor: Actor, env: Record<string, string | undefined> = process.env) {
  const phone = await activePhone(c, actor.id)
  if (phone && actor.qaSession !== true && isProductionRuntime(env) && FICTIONAL_TEST_NUMBER.test(phone.phone_e164 ?? "")) return null
  return phone
}

/**
 * An unconsumed registration invitation for this person: one they redeemed with a code, or an email-bound
 * invitation for their proven account email (applied automatically, like team invitations).
 */
async function invitationFor(c: C, userId: string) {
  const s = svc(c)
  const apps = await s.listOnboardingApplications({ user_id: userId, status: "provisioned" }, { take: 100 })
  const consumed = new Set(apps.map((a: any) => a.data?.registration_invitation_id).filter(Boolean))
  const used = await s.listRegistrationInvitations({ used_by: userId, status: "used" }, { take: 20, order: { used_at: "DESC" } })
  const mine = used.find((i: any) => !consumed.has(i.id))
  if (mine) return mine
  const [u] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  // Only an email PROVEN to Sedra (provider identity linking policy, ADR 0017) picks up an email-bound invitation.
  const email = await userEmailProven(c, u)
  if (!email) return null
  const byEmail = await s.listRegistrationInvitations({ email, status: "pending" }, { take: 5 })
  return byEmail.find((i: any) => new Date(i.expires_at).getTime() > Date.now()) ?? null
}

/** Eligibility to create a business, with stable reason codes (all of them, so the app can guide the person). */
export async function eligibility(c: C, actor: Actor, opts: { retryOf?: string } = {}) {
  const policy = await getPolicy(c)
  const reasons: string[] = []
  const phone = await registrationPhone(c, actor)
  const phoneRequired = phoneRequiredToCreate(policy)
  if (phoneRequired && !phone) reasons.push("phone_verification_required")
  // Without working phone verification, the account proves itself with its sign-in email (Apple, Google, email).
  if (!phoneRequired && !phone && !actor.platformAdmin) {
    const [u] = await c.resolve(Modules.USER).listUsers({ id: actor.id }, { take: 1 })
    if (!(await userEmailProven(c, u))) reasons.push("email_verification_required")
  }
  const owned = await ownedBusinesses(c, actor.id)
  const realOwned = owned.filter((t: any) => !isTestBusiness(t))
  const existingMerchant = realOwned.length > 0
  const invitation = policy.registration_mode === "invitation_only" && !existingMerchant ? await invitationFor(c, actor.id) : null
  if (policy.registration_mode === "invitation_only" && !existingMerchant && !invitation && !actor.platformAdmin) reasons.push("registration_invitation_required")
  const qa = actor.qaSession === true || (await isTestIdentity(c, actor.id))
  const fp = await freePlan(c, policy, qa)
  if (fp.problem) reasons.push(fp.problem)
  // Test identities count only their QA businesses against the QA limit; real accounts count free businesses.
  const freeUsed = owned.filter((t: any) => settingsOf(t).onboarding?.self_service === true && settingsOf(t).onboarding?.application_id !== opts.retryOf && (qa ? settingsOf(t).onboarding?.qa_plan === true : settingsOf(t).onboarding?.free_plan === true)).length
  const limit = qa ? policy.qa_business_limit : policy.free_business_limit
  if (freeUsed >= limit) reasons.push("free_business_limit_reached")
  if (!publicCountries(policy).length) reasons.push("registration_unavailable")
  return {
    eligible: reasons.length === 0, reasons,
    registration_mode: policy.registration_mode,
    phone: phoneView(phone), phone_required: phoneRequired,
    free_businesses: { used: freeUsed, limit },
    qa_identity: qa || undefined,
    free_plan: fp.plan ? { code: fp.plan.code, name: fp.plan.display_name ?? fp.plan.name, card_required: false } : null,
    invitation: invitation ? { id: invitation.id, expires_at: invitation.expires_at } : null,
    existing_merchant: existingMerchant,
    countries: publicCountries(policy),
    terms_version: TERMS_VERSION,
  }
}

/* ---------------------------------------------------------------- registration invitations */

export async function createRegistrationInvitation(c: C, actor: Actor, b: { email?: string | null; phone_e164?: string | null; note?: string | null; days?: number }) {
  if (!actor.platformAdmin) throw new FouladError("forbidden", "Platform Admin only")
  const code = `SDR-R-${crypto.randomBytes(6).toString("hex").toUpperCase()}`
  const inv = await svc(c).createRegistrationInvitations({ code_hash: hashInviteCode(code), email: b.email?.toLowerCase() ?? null, phone_e164: b.phone_e164 ?? null, note: b.note ?? null, status: "pending", expires_at: new Date(Date.now() + (b.days ?? 14) * 864e5), created_by: actor.id })
  await invitationEvent(c, actor.id, "created", { invitation_ids: [inv.id], email: inv.email, phone: inv.phone_e164 ? "set" : null, expires_at: inv.expires_at, kind: "admin" })
  return { invitation: { id: inv.id, email: inv.email, expires_at: inv.expires_at, status: inv.status }, code }
}

/** Redeem a merchant registration invitation. reason codes: invalid_code, invitation_used, invitation_expired, invitation_revoked, wrong_account. */
export async function redeemRegistrationInvitation(c: C, actor: Actor, code: string) {
  const s = svc(c)
  const [inv] = await s.listRegistrationInvitations({ code_hash: hashInviteCode(String(code ?? "").trim().toUpperCase()) }, { take: 1 })
  if (!inv) throw new FouladError("not_found", "This invitation code is not valid", { reason: "invalid_code" })
  if (inv.status === "used") throw new FouladError("conflict", inv.used_by === actor.id ? "You already used this invitation" : "This invitation was already used", { reason: inv.used_by === actor.id ? "invitation_already_redeemed" : "invitation_used" })
  if (inv.status === "revoked") throw new FouladError("conflict", "This invitation was cancelled", { reason: "invitation_revoked" })
  if (inv.status === "expired" || new Date(inv.expires_at).getTime() < Date.now()) {
    if (inv.status !== "expired") await expireInvitation(c, inv.id)
    throw new FouladError("conflict", "This invitation has expired", { reason: "invitation_expired" })
  }
  if (inv.email || inv.phone_e164) {
    const users = c.resolve(Modules.USER)
    const [u] = await users.listUsers({ id: actor.id }, { take: 1 })
    const phone = await activePhone(c, actor.id)
    const ok = (inv.email && u?.email?.toLowerCase() === inv.email) || (inv.phone_e164 && phone?.phone_e164 === inv.phone_e164)
    if (!ok) throw new FouladError("forbidden", "This invitation was sent to a different email or mobile number", { reason: "wrong_account" })
  }
  if (!(await consumeInvitation(c, inv.id, actor.id, { via: "code" }))) throw new FouladError("conflict", "This invitation was already used", { reason: "invitation_used" })
  return { redeemed: true, invitation_id: inv.id }
}

/* ---------------------------------------------------------------- drafts */

export async function currentApplication(c: C, userId: string) {
  const [a] = await svc(c).listOnboardingApplications({ user_id: userId, status: ["draft", "provisioning", "failed"] }, { take: 1, order: { updated_at: "DESC" } })
  return a ?? null
}

export function applicationView(a: any | null) {
  if (!a) return null
  const stale = a.status === "provisioning" && a.provisioning_started_at && Date.now() - new Date(a.provisioning_started_at).getTime() > STALE_MS
  return { id: a.id, status: stale ? "failed" : a.status, data: a.data ?? {}, tenant_id: a.tenant_id, error: stale ? { code: "provisioning_timeout", retryable: true } : a.error, updated_at: a.updated_at, provisioned_at: a.provisioned_at, retryable: stale || a.status === "failed" }
}

/** Save (merge) the resumable draft. Only the person's own draft; nothing is provisioned here. */
export async function saveDraft(c: C, actor: Actor, patch: DraftDataT) {
  const policy = await getPolicy(c)
  if (patch.business?.country && !countryOf(policy, patch.business.country)?.registration_enabled) throw new FouladError("invalid_input", "Registration is not available in this country yet", { reason: "country_not_supported" })
  if (patch.business?.activities?.length) {
    const country = countryOf(policy, patch.business.country ?? "bh")
    const bad = patch.business.activities.filter((a) => !country?.activities.some((x) => x.key === a && x.enabled))
    if (bad.length) throw new FouladError("invalid_input", "Choose supported business activities", { reason: "activity_not_supported", activities: bad })
  }
  const s = svc(c)
  const a = await currentApplication(c, actor.id)
  if (a?.status === "provisioning" && !applicationView(a)!.retryable) throw new FouladError("conflict", "Your business is being created", { reason: "provisioning_in_progress" })
  const prev = a?.data ?? {}
  const data = { ...prev, ...patch, personal: { ...(prev.personal ?? {}), ...(patch.personal ?? {}) }, business: { ...(prev.business ?? {}), ...(patch.business ?? {}) } }
  const row = a ? await s.updateOnboardingApplications({ id: a.id, data, status: a.status === "failed" ? "draft" : a.status }) : await s.createOnboardingApplications({ user_id: actor.id, status: "draft", data })
  return applicationView(row)
}

export async function abandonDraft(c: C, actor: Actor) {
  const a = await currentApplication(c, actor.id)
  if (!a) return { abandoned: false }
  if (a.status === "provisioning") throw new FouladError("conflict", "Your business is being created", { reason: "provisioning_in_progress" })
  await svc(c).updateOnboardingApplications({ id: a.id, status: "abandoned" })
  return { abandoned: true }
}

/* ---------------------------------------------------------------- provisioning */

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 36) || "business"

/**
 * Handle for a new self-service business. A "qa-" handle marks a test business (test-business.ts) and "sedra…" is
 * reserved (website-address.ts), so a real identity's business named e.g. "QA Consulting" or "Sedra Flowers" gets
 * "shop-qa-consulting" / "shop-sedra-flowers" instead. Test identities keep the plain slug ("qa-…" stays a test handle).
 */
export const isTestOrReservedHandle = (h: string) => /^qa(-|$)/.test(h) || h.startsWith("sedra")
/** The application's saved handle, or "" when it must be recomputed (a qa-/sedra… handle saved for a real identity). */
export async function usableReservedHandle(tenants: any, handle: string | null | undefined, appId: string, testIdentity: boolean) {
  if (!handle) return ""
  if (testIdentity || !isTestOrReservedHandle(handle)) return handle
  const [existing] = await tenants.listTenants({ handle }, { take: 1 })
  return existing && settingsOf(existing).onboarding?.application_id === appId ? handle : ""
}
export function handleBaseFor(name: string, testIdentity: boolean) {
  const base = slug(name)
  if (testIdentity || !isTestOrReservedHandle(base)) return base
  return `shop-${base}`.slice(0, 36).replace(/-+$/, "")
}

async function claim(c: C, appId: string) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(
    `update foulad_onboarding_application set status = 'provisioning', provisioning_started_at = now(), error = null, updated_at = now()
      where id = ? and deleted_at is null and (status in ('draft','failed') or (status = 'provisioning' and provisioning_started_at < now() - interval '2 minutes')) returning id`, [appId])
  return (r.rows ?? []).length === 1
}

export type ProvisionInput = { application_id?: string; accept_terms: { version: string; accepted: true }; declarations?: { information_accurate: true } }

/**
 * Creates the business. Requires an Idempotency-Key. Same key + same request returns the same business (replayed);
 * same key + different request is idempotency_conflict. A concurrent call while provisioning returns status
 * "provisioning" (poll GET /onboarding). Steps: business + tenant records, storefront channel and key, owner
 * membership, free plan, modules for the chosen activities, Sedra website address, billing account (no card),
 * verification record (prefilled from the registry when a CR was given), and the setup checklist.
 */
export async function provisionBusiness(c: C, actor: Actor, idempotencyKey: string | undefined, b: ProvisionInput) {
  // An unexpected error (a database error can carry personal data in its text) leaves as a stable retryable error, class only.
  return provisionBusinessInner(c, actor, idempotencyKey, b).catch((e: any) => { throw stableError(e, "provisioning_failed", "Creating the business failed. Retry with the same Idempotency-Key.") })
}

async function provisionBusinessInner(c: C, actor: Actor, idempotencyKey: string | undefined, b: ProvisionInput) {
  if (!idempotencyKey || !/^[A-Za-z0-9_\-:.]{8,128}$/.test(idempotencyKey)) throw new FouladError("idempotency_key_required", "Send an Idempotency-Key header (8-128 characters)")
  if (actor.type !== "user") throw new FouladError("forbidden", "Businesses are created by a person in the Sedra app", { reason: "human_only" })
  if (b.accept_terms?.accepted !== true || b.accept_terms.version !== TERMS_VERSION) throw new FouladError("invalid_input", "Accept the current Sedra merchant terms", { reason: "terms_not_accepted", terms_version: TERMS_VERSION })
  const s = svc(c)
  const requestHash = sha(JSON.stringify({ a: b.application_id ?? null, t: b.accept_terms.version }))
  const [byKey] = await s.listOnboardingApplications({ user_id: actor.id, idempotency_key: idempotencyKey }, { take: 1 })
  if (byKey) {
    if (byKey.request_hash && byKey.request_hash !== requestHash) throw new FouladError("idempotency_conflict", "This Idempotency-Key was used with a different request")
    if (byKey.status === "provisioned") return { status: "provisioned", replayed: true, ...(await result(c, byKey)) }
  }
  let app = byKey ?? (b.application_id ? (await s.listOnboardingApplications({ id: b.application_id, user_id: actor.id }, { take: 1 }))[0] : await currentApplication(c, actor.id))
  if (!app) throw new FouladError("not_found", "Start your registration first", { reason: "no_draft" })
  if (app.status === "provisioned") return { status: "provisioned", replayed: true, ...(await result(c, app)) }
  if (app.status === "abandoned") throw new FouladError("conflict", "This registration was cancelled", { reason: "draft_abandoned" })

  const el = await eligibility(c, actor, { retryOf: app.id })
  if (!el.eligible) throw new FouladError("forbidden", "You cannot create a business yet", { reason: el.reasons[0], reasons: el.reasons, eligibility: el })
  // Refused BEFORE anything is created: a business must never be left without an owner because the account was deleted meanwhile.
  await assertAccountActive(c, actor.id)
  const policy = await getPolicy(c)
  const d: DraftDataT = app.data ?? {}
  const missing = [!d.business?.name && "business.name", !d.business?.country && "business.country", !d.business?.activities?.length && "business.activities", !d.personal?.first_name && "personal.first_name"].filter(Boolean)
  if (missing.length) throw new FouladError("invalid_input", "Complete your registration details first", { reason: "draft_incomplete", missing })
  const country = countryOf(policy, d.business!.country)!
  if (!byKey) {
    if (app.idempotency_key && app.idempotency_key !== idempotencyKey && app.status === "provisioning") return { status: "provisioning", replayed: false, application: applicationView(app) }
    await s.updateOnboardingApplications({ id: app.id, idempotency_key: idempotencyKey, request_hash: requestHash, terms: { version: b.accept_terms.version, accepted_at: new Date().toISOString(), declarations: b.declarations ?? null } })
  }
  if (!(await claim(c, app.id))) {
    ;[app] = await s.listOnboardingApplications({ id: app.id }, { take: 1 })
    if (app.status === "provisioned") return { status: "provisioned", replayed: true, ...(await result(c, app)) }
    return { status: "provisioning", replayed: false, application: applicationView(app) }
  }
  let createdTenantId: string | null = null
  try {
    ;[app] = await s.listOnboardingApplications({ id: app.id }, { take: 1 })
    const tenants = c.resolve(TENANT_MODULE)
    // 1. A handle reserved for this application (stable across retries).
    let handle: string = app.data?.reserved_handle
    // A QA session always provisions as a test identity (phone-only QA accounts have no reserved email).
    const qaIdentity = actor.qaSession === true || (await isTestIdentity(c, actor.id))
    // A qa-/sedra… handle reserved for a real identity before handleBaseFor existed is recomputed, unless this
    // application already created its business under it (then it is kept; src/scripts/qa-handle-real-owners.ts lists those).
    handle = await usableReservedHandle(tenants, handle, app.id, qaIdentity)
    if (!handle) {
      const base = handleBaseFor(d.business!.name!, qaIdentity)
      handle = base
      for (let i = 2; isReservedBusinessHandle(handle) || (await tenants.listTenants({ handle }, { take: 1 })).length; i++) handle = `${base}-${i}`
      await s.updateOnboardingApplications({ id: app.id, data: { ...app.data, reserved_handle: handle } })
    }
    // 2. Business, storefront channel, stock location, shipping, publishable key, website address (idempotent by handle).
    // A business left incomplete by an earlier failed attempt of THIS application (no seat) is discarded and built again: the retry converges.
    const r = await provisionCompleting(c, () => provisionTenant(c, { handle, status: "suspended", settings: { [PENDING_OWNER]: true, onboarding: { application_id: app.id } }, name: d.business!.name!, default_locale: d.business!.default_locale ?? country.default_locale, currency_code: d.business!.currency_code ?? country.currency_code, timezone: d.business!.timezone ?? country.timezone, industry: d.business!.industry ?? null }), (st) => st.onboarding?.application_id === app.id)
    const tenant = r.tenant
    const owner = settingsOf(tenant).onboarding?.application_id
    // Only a business stamped with THIS application is ever suspended or activated by this call (never another applicant's).
    if (owner && owner !== app.id) throw new FouladError("conflict", "Business address collision; retry", { reason: "handle_collision" })
    createdTenantId = tenant.id
    // A business whose infrastructure was not completed (a failure inside provisionTenant) is never seated or activated: an operator decides.
    if (settingsOf(tenant)[PENDING_OWNER] && !settingsOf(tenant).infra_complete) throw new FouladError("conflict", "The business setup is incomplete", { reason: "business_setup_incomplete" })
    const fp = await freePlan(c, policy, qaIdentity)
    if (!fp.plan || fp.problem) throw new FouladError("conflict", "The free plan is not available", { reason: fp.problem ?? "free_plan_not_configured" })
    let invitation = await invitationFor(c, actor.id)
    if (invitation && invitation.status === "pending") {
      // Email-bound invitation for this verified email: consumed now, atomically (single use), audited.
      if (!(await consumeInvitation(c, invitation.id, actor.id, { application_id: app.id, via: "email" }))) throw new FouladError("forbidden", "Your registration invitation is no longer valid", { reason: "registration_invitation_required" })
      invitation = { ...invitation, status: "used" }
    }
    // Businesses created by test identities (reserved test emails, fictional test numbers) are test businesses:
    // hidden from the public and reports, and still subject to the commercial lock so QA can exercise it.
    const [me] = await c.resolve(Modules.USER).listUsers({ id: actor.id }, { take: 1 })
    const myPhone = await registrationPhone(c, actor)
    const testIdentity = actor.qaSession === true || isTestEmail(String(me?.email ?? "")) || (!isProductionRuntime() && FICTIONAL_TEST_NUMBER.test(myPhone?.phone_e164 ?? ""))
    const settings = {
      ...settingsOf(tenant), ...(testIdentity ? { test_business: true, verification_gate_test: true } : {}), demo_data: false, plan_code: fp.plan.code, plan_version: fp.plan.version, business_name_ar: d.business!.name_ar ?? undefined,
      onboarding: { self_service: true, application_id: app.id, created_by: actor.id, country: country.code, activities: d.business!.activities, free_plan: !qaIdentity, qa_plan: qaIdentity, terms_version: b.accept_terms.version, created_at: settingsOf(tenant).onboarding?.created_at ?? new Date().toISOString() },
    }
    await tenants.updateTenants({ id: tenant.id, settings })
    // 3. Owner membership.
    const [m] = await tenants.listTenantMembers({ tenant_id: tenant.id, actor_type: "user", actor_id: actor.id }, { take: 1 })
    if (!m) await createUserSeat(c, { tenant_id: tenant.id, actor_id: actor.id, role: "owner" })
    // The business was born suspended: it becomes active only now that its owner seat exists.
    await activateOwnedTenant(c, tenant.id)
    // 4. Modules: the chosen activities plus every available module the plan includes (owner decision 2026-12-05:
    // a new business gets everything its package includes). Marketplace operation is a different kind of business and
    // is enabled only when chosen as an activity.
    const states = await moduleStates(c, tenant.id)
    const wanted = new Set([
      ...country.activities.filter((a) => d.business!.activities!.includes(a.key)).flatMap((a) => a.modules),
      ...states.modules.filter((x: any) => x.entitled && x.status === "available" && x.id !== "marketplace").map((x: any) => x.id),
    ])
    const bm = c.resolve(BUSINESS_MODULE)
    for (const id of wanted) {
      const st = states.modules.find((x: any) => x.id === id)
      if (!st || st.enabled || !st.entitled) continue
      const [row] = await bm.listBusinessModules({ tenant_id: tenant.id, module_id: id }, { take: 1 })
      if (row) await bm.updateBusinessModules({ id: row.id, status: "enabled", enabled_at: new Date(), changed_by: "system:onboarding" })
      else await bm.createBusinessModules({ tenant_id: tenant.id, module_id: id, status: "enabled", enabled_at: new Date(), changed_by: "system:onboarding" })
    }
    invalidateModuleGate(tenant.id)
    // 4a. Cash on delivery is on by default for a new business that sells physical products (owner directive
    // 2026-12-05, enable by default). Bank transfer stays off until the owner enters bank details. Set only once: a
    // retry or an owner's later choice is never overwritten. Checkout still needs a verified business (commercial lock).
    if (wanted.has("commerce.physical") && settingsOf(await tenants.retrieveTenant(tenant.id)).offline_payments === undefined) {
      await require("../offline-payments").setOfflineMethods(c, tenant.id, { cash_on_delivery: { enabled: true } })
    }
    // 4b. A professional website DRAFT from the Sedra default theme and the industry preset (never published; the owner
    // reviews, edits and publishes it). Failure never blocks creating the business.
    await require("../website-templates").createStarterDraft(c, tenant.id, d.business!.industry ?? tenant.industry ?? null)
    // 5. Subscription account on the free plan (no card; complimentary while the plan has no price).
    await ensureAccount(c, tenant.id)
    // 6. Verification record, prefilled from the registry when a registration number was given.
    const v = await verificationOf(c, tenant.id, { country: country.code })
    if (d.business!.registration_number && d.business!.licence_type && v.status === "not_started") {
      try {
        const lk = await lookupRegistration(c, { country: country.code, licence_type: d.business!.licence_type, registration_number: d.business!.registration_number, branch_number: d.business!.branch_number ?? null }, actor.id, { noPaid: qaIdentity })
        const rec = lk.outcome === "found" ? lk.records.find((x) => !d.business!.branch_number || x.branch_number === d.business!.branch_number) ?? null : null
        await svc(c).updateBusinessVerifications({ id: v.id, status: "in_progress", licence_type: d.business!.licence_type, registration_number: d.business!.registration_number, branch_number: d.business!.branch_number ?? rec?.branch_number ?? null, registry: lk, registry_source: lk.source.provider, registry_checked_at: new Date(lk.fetched_at), ...(rec ? { legal_name_en: rec.name_en, legal_name_ar: rec.name_ar, legal_entity_type: rec.legal_entity_type, licence_expires_at: rec.expires_at ? new Date(rec.expires_at) : null } : {}) })
      } catch {
        // A registry problem never blocks creating the business; verification continues later.
      }
    }
    // 7. Personal details on the account.
    if (d.personal?.first_name) await c.resolve(Modules.USER).updateUsers({ id: actor.id, first_name: d.personal.first_name, last_name: d.personal.last_name ?? null }).catch(() => undefined)
    // 8. No accounting infrastructure at registration: a ledger is created lazily by the first financial fact (ERP lazy provisioning).
    const done = await s.updateOnboardingApplications({ id: app.id, status: "provisioned", tenant_id: tenant.id, provisioned_at: new Date(), error: null, data: { ...app.data, registration_invitation_id: invitation?.id ?? app.data?.registration_invitation_id ?? null } })
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: actor.id, tenant_id: tenant.id, capability: "onboarding.business.provision", action_class: "write", status: "success", channel: "app", input_redacted: { application_id: app.id, country: country.code, activities: d.business!.activities }, result_summary: { tenant_id: tenant.id, handle, plan_code: fp.plan.code }, duration_ms: 0 }).catch(() => undefined)
    await notifyUsers(c, [actor.id], { title: "Your business is ready", body: `${d.business!.name} was created. Continue with the setup checklist.`, data: { type: "onboarding", tenant_id: tenant.id, deep_link: `sedra://business/${tenant.id}/setup`, route: "business.setup" } }).catch(() => undefined)
    return { status: "provisioned", replayed: false, ...(await result(c, done)) }
  } catch (e: any) {
    // Any error between the business and its owner seat: the business is born suspended and stays so (suspended again here when it
    // was created active before this change); a failed rollback is logged and audited by suspendIfOwnerless.
    if (createdTenantId) await suspendIfOwnerless(c, createdTenantId, e?.details?.reason === "account_deleted" ? "owner_account_deleted_during_provisioning" : "provisioning_failed_before_owner_seat")
    await s.updateOnboardingApplications({ id: app.id, status: "failed", error: { code: e?.details?.reason ?? e?.code ?? "provisioning_failed", cause: errorClass(e), retryable: true } })
    throw e instanceof FouladError ? e : new FouladError("internal", "Creating the business failed. Retry with the same Idempotency-Key.", { reason: "provisioning_failed", retryable: true })
  }
}

async function result(c: C, app: any) {
  const t = app.tenant_id ? await c.resolve(TENANT_MODULE).retrieveTenant(app.tenant_id) : null
  return {
    application: applicationView(app),
    business: t ? { tenant_id: t.id, handle: t.handle, name: t.name, currency_code: t.default_currency_code, timezone: t.timezone, website_url: await websiteUrl(c, t.id).catch(() => null), role: "owner", is_test_business: isTestBusiness(t), publishable_key: await publishableKey(c, t.id) } : null,
  }
}

/* ---------------------------------------------------------------- customer identity -> merchant identity */

/**
 * One person, one Sedra identity: links an existing Sedra shopping account to this merchant account. Proof of both:
 * the merchant session (this request) and a valid signed-in customer token. Links are one-to-one.
 */
export async function linkCustomerAccount(c: C, userId: string, customerToken: string) {
  const jwt = require("jsonwebtoken")
  const { http } = c.resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
  let claims: any
  try { claims = jwt.verify(customerToken, http.jwtSecret, http.jwtOptions?.algorithms ? { algorithms: http.jwtOptions.algorithms } : undefined) }
  catch { throw new FouladError("unauthenticated", "Sign in to your Sedra shopping account again", { reason: "invalid_customer_token" }) }
  if (claims.actor_type !== "customer" || !claims.actor_id) throw new FouladError("unauthenticated", "Sign in to your Sedra shopping account again", { reason: "invalid_customer_token" })
  // A signed-out (revoked) shopping session cannot make a link, although its signature is still valid.
  try { await assertCustomerTokenCurrent(c, claims.actor_id, `Bearer ${customerToken}`) }
  catch (e) {
    if (!(e instanceof FouladError)) throw e
    throw new FouladError("unauthenticated", "Sign in to your Sedra shopping account again", { reason: "invalid_customer_token" })
  }
  const users = c.resolve(Modules.USER)
  const customers = c.resolve(Modules.CUSTOMER)
  const cu = await customers.retrieveCustomer(claims.actor_id).catch(() => null)
  if (!cu) throw new FouladError("not_found", "Shopping account not found", { reason: "invalid_customer_token" })
  // Under the person's account lock (the one the deletion marker takes): a link and a deletion never interleave, a marked account is refused,
  // and the metadata is written by atomic jsonb merges, so a read taken before the marker can never write the old metadata back over it.
  await withTenantOwnerLock(c, [], async () => {
    await assertAccountActive(c, userId)
    const [u] = await users.listUsers({ id: userId }, { take: 1 })
    const [fresh] = await customers.listCustomers({ id: cu.id }, { take: 1 })
    const linkedUser = fresh?.metadata?.sedra_merchant_user_id
    if (linkedUser && linkedUser !== userId) throw new FouladError("conflict", "This shopping account is linked to another merchant account", { reason: "customer_already_linked" })
    const linkedCustomer = u?.metadata?.sedra_customer_id
    if (linkedCustomer && linkedCustomer !== cu.id) throw new FouladError("conflict", "This merchant account is linked to another shopping account", { reason: "account_already_linked" })
    const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    // Both directions in ONE transaction, each by a conditional row update: never a one-sided link, never a link to a shopping account whose
    // erasure has started, and two merchant accounts (two different account locks) can never both take the same shopping account.
    await pg.transaction(async (trx: any) => {
      const upd = await trx.raw(`update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_customer_id', ?::text), updated_at = now() where id = ? and deleted_at is null and not jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_deleted_at') returning id`, [cu.id, userId])
      if (!upd.rows.length) throw new FouladError("unauthenticated", "This account has been deleted", { reason: "account_deleted" })
      const linked = await trx.raw(`update customer set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_merchant_user_id', ?::text), updated_at = now()
          where id = ? and deleted_at is null and not jsonb_exists_any(coalesce(metadata, '{}'::jsonb), array['sedra_erased_at', 'sedra_erase_claimed_at'])
            and coalesce(metadata->>'sedra_merchant_user_id', '') in ('', ?) returning id`, [userId, cu.id, userId])
      if (linked.rows.length) return
      const [row] = (await trx.raw(`select coalesce(metadata->>'sedra_merchant_user_id', '') as other from customer where id = ? and deleted_at is null and not jsonb_exists_any(coalesce(metadata, '{}'::jsonb), array['sedra_erased_at', 'sedra_erase_claimed_at'])`, [cu.id])).rows
      if (row && row.other && row.other !== userId) throw new FouladError("conflict", "This shopping account is linked to another merchant account", { reason: "customer_already_linked" })
      throw new FouladError("unauthenticated", "Sign in to your Sedra shopping account again", { reason: "invalid_customer_token" })
    })
  }, { userIds: [userId] })
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: userId, tenant_id: null, capability: "account.customer.link", action_class: "sensitive", status: "success", channel: "app", input_redacted: { customer_id: cu.id }, result_summary: null, duration_ms: 0 }).catch(() => undefined)
  return customerLinkOf(c, userId)
}

export async function customerLinkOf(c: C, userId: string) {
  const [u] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  const id = u?.metadata?.sedra_customer_id ?? null
  return { linked: !!id, customer_id: id }
}

/* ---------------------------------------------------------------- transition audit */

/**
 * Read-only compatibility audit of existing businesses and staff against the new rules, so enforcement never
 * silently interrupts legitimate operations. Recommends the transition policy.
 */
export async function compatibilityAudit(c: C) {
  const policy = await getPolicy(c)
  const tenants = c.resolve(TENANT_MODULE)
  const all = await tenants.listTenants({}, { take: 1000 })
  const rows: any[] = []
  for (const t of all) {
    const members = await tenants.listTenantMembers({ tenant_id: t.id, actor_type: "user" }, { take: 500 })
    let withoutPhone = 0
    for (const m of members) if (!(await activePhone(c, m.actor_id))) withoutPhone++
    const st = await commercialState(c, t)
    const [v] = await svc(c).listBusinessVerifications({ tenant_id: t.id }, { take: 1 })
    rows.push({
      tenant_id: t.id, handle: t.handle, name: t.name, is_test_business: isTestBusiness(t), self_service: settingsOf(t).onboarding?.self_service === true,
      staff: members.length, staff_without_verified_phone: withoutPhone, verification_status: v?.status ?? "not_started",
      can_transact_now: st.can_transact, reason_now: st.reason,
      blocked_if_enforcement_all: !isTestBusiness(t) && !["verified", "expiring_soon"].includes(v?.status ?? "not_started"),
      blocked_if_phone_enforced: withoutPhone,
    })
  }
  const real = rows.filter((r) => !r.is_test_business)
  return {
    policy: { phone_requirement: policy.phone_requirement, verification_enforcement: policy.verification_enforcement, legacy_verification_deadline: policy.legacy_verification_deadline },
    summary: {
      businesses: rows.length, real_businesses: real.length,
      real_businesses_not_verified: real.filter((r) => r.blocked_if_enforcement_all).length,
      real_staff_without_verified_phone: real.reduce((n, r) => n + r.staff_without_verified_phone, 0),
    },
    businesses: rows,
    transition_policy: [
      "Keep verification_enforcement = new_businesses: existing businesses keep selling; only self-service registrations need verification before selling.",
      "Keep phone_requirement = onboarding_only until the Sedra app ships phone verification and existing staff have verified.",
      "To bring existing businesses in: invite them to verify, set legacy_verification_deadline (at least 30 days ahead), then set verification_enforcement = all. Before the deadline they keep selling; after it, unverified businesses pause new sales only.",
      "Switch phone_requirement to enforced only when this audit shows no real staff without a verified phone, or after notifying them.",
    ],
  }
}

async function publishableKey(c: C, tenantId: string) {
  const ids = await TenantScope.publishableKeyIds(c, tenantId).catch(() => [] as string[])
  if (!ids.length) return null
  const [k] = await c.resolve(Modules.API_KEY).listApiKeys({ id: ids, type: "publishable", revoked_at: null }, { take: 1 })
  return k?.token ?? null
}
