import crypto from "crypto"
import { assertNotPermanentQa, isPermanentQaBusiness, logPermanentQaRefusalOnce } from "./qa-permanent"
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { TENANT_MODULE } from "../../../modules/tenant"
import { FouladError } from "../errors"
import { seal, open } from "../secret-box"
import { notifyUsers } from "../push"
import { isTestBusiness } from "../test-business"
import { roleIn, type Actor } from "../authz"
import { countryOf, getPolicy, type CountryConfigT, type Policy } from "./policy"
import { isTestRegistration, lookupRegistration, officialRegistryUrl, type LookupResult, type RegistryRecord } from "./business-registry"
import { activePhone } from "./phone"
import { resolveNotificationActions } from "../notification-meta"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/**
 * Business verification: proves that a business is a real, active, licensed business and that the person asking
 * may represent it. Separate from account creation and phone verification. Free of charge, including manual review.
 *
 * Lifecycle: not_started -> in_progress -> submitted -> (verified | under_review -> verified | info_required |
 * rejected) ; verified -> expiring_soon -> expired (optional legal grace period) ; any -> suspended | revoked (Platform
 * Admin). Automatic approval happens only when every required check passes on authorized registry data; anything
 * incomplete, inconsistent or unverifiable goes to manual review. A public registry lookup alone never proves authority.
 */
type C = any
const svc = (c: C) => c.resolve(ONBOARDING_MODULE)
const settingsOf = (t: any) => (typeof t?.settings === "string" ? JSON.parse(t.settings) : t?.settings) ?? {}

export const EDITABLE = new Set(["not_started", "in_progress", "info_required", "rejected", "expiring_soon", "expired"])
export const AUTHORITY_ROLES = ["owner_or_partner", "authorized_signatory", "authorized_representative"] as const
export type CheckState = "pass" | "fail" | "manual" | "pending"
const MAX_DOC = 5 * 1024 * 1024
const DOC_KINDS: [string, (b: Buffer) => boolean][] = [
  ["image/png", (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ["image/jpeg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["application/pdf", (b) => b.subarray(0, 5).toString("latin1") === "%PDF-"],
]

/* ---------------------------------------------------------------- rows and history */

export async function verificationOf(c: C, tenantId: string, createWith?: { country?: string }) {
  const [v] = await svc(c).listBusinessVerifications({ tenant_id: tenantId }, { take: 1 })
  if (v) return v
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const country = createWith?.country ?? settingsOf(t).onboarding?.country ?? "bh"
  try {
    return await svc(c).createBusinessVerifications({ tenant_id: tenantId, country_code: country, status: "not_started" })
  } catch {
    const [again] = await svc(c).listBusinessVerifications({ tenant_id: tenantId }, { take: 1 })
    return again
  }
}

async function transition(c: C, v: any, to: string | null, kind: string, who: { type: "user" | "platform_admin" | "system"; id: string | null }, extra: Record<string, unknown> = {}, reason?: string | null, evidence?: unknown) {
  const patch: any = { id: v.id, ...extra }
  if (to) patch.status = to
  const updated = await svc(c).updateBusinessVerifications(patch)
  await svc(c).createVerificationEvents({ verification_id: v.id, tenant_id: v.tenant_id, kind, from_status: v.status, to_status: to ?? v.status, actor_type: who.type, actor_id: who.id, reason: reason ?? null, evidence: (evidence ?? null) as any })
  try {
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
      actor_type: who.type === "system" ? "system" : "user", actor_id: who.id ?? "system", tenant_id: v.tenant_id, capability: `verification.${kind}`, action_class: "sensitive",
      status: "success", channel: who.type === "platform_admin" ? "app.admin" : "app", input_redacted: { from: v.status, to: to ?? v.status, reason: reason ?? null } as any, result_summary: null, duration_ms: 0,
    })
  } catch {}
  // Central business profile: a transition to "verified" records the legal identity it verified (the only way profile
  // fields become "verified"). Best effort: the profile never blocks verification.
  if (updated?.status === "verified") {
    try {
      await require("../business-profile").recordVerifiedIdentity(c, updated)
    } catch (e) {
      c.resolve("logger")?.error?.(`[foulad] business profile verified identity not recorded: ${(e as Error).message}`)
    }
  }
  return updated
}

async function teamLeads(c: C, tenantId: string) {
  const members = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: ["owner", "manager"] }, { take: 50 })
  return members.map((m: any) => m.actor_id)
}

const STATUS_TEXT: Record<string, { title: string; body: string }> = {
  verified: { title: "Your business is verified", body: "You can now accept orders, payments and reservations once your sales channels are ready." },
  info_required: { title: "More information needed", body: "The Sedra team needs more information to verify your business." },
  rejected: { title: "Business verification was not approved", body: "Open your verification to see why and what to do next." },
  expiring_soon: { title: "Your business licence expires soon", body: "Renew your licence and update it in Sedra to keep selling without interruption." },
  expired: { title: "Your business licence has expired", body: "New orders, payments and reservations are paused until the renewed licence is verified." },
  suspended: { title: "Business verification suspended", body: "New sales are paused. Open your verification for details." },
  revoked: { title: "Business verification revoked", body: "New sales are paused. Open your verification for details." },
  under_review: { title: "Verification under review", body: "The Sedra team is reviewing your business verification." },
}

/** Notification with a deep link into the business's verification screen. */
export async function notifyVerification(c: C, tenantId: string, status: string, extra: Record<string, string> = {}) {
  const text = STATUS_TEXT[status]
  if (!text) return
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  await notifyUsers(c, await teamLeads(c, tenantId), {
    title: text.title, body: `${t.name}: ${text.body}`,
    data: { type: "business_verification", tenant_id: tenantId, status, deep_link: `sedra://business/${tenantId}/verification`, route: "business.verification", ...extra },
  }).catch(() => undefined)
}

async function notifyReviewers(c: C, tenantId: string, kind: string) {
  const admins = await c.resolve(TENANT_MODULE).listPlatformAdmins({}, { take: 50 })
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  await notifyUsers(c, admins.map((a: any) => a.user_id), {
    title: "Business verification to review", body: `${t.name} ${kind === "resubmitted" ? "sent more information" : "submitted business verification"}.`,
    data: { type: "verification_review", tenant_id: tenantId, deep_link: `sedra://admin/verifications/${tenantId}`, route: "admin.verification" },
  }).catch(() => undefined)
}

/* ---------------------------------------------------------------- official registry evidence */

export const OFFICIAL_EVIDENCE_MAX_AGE_DAYS = 30
/** Official registry evidence recorded by a reviewer, if recent enough to rely on. */
export function officialEvidence(v: any) {
  const o = v?.registry_override
  if (!o || o.attested !== true || !o.recorded_at) return null
  if (Date.now() - new Date(o.recorded_at).getTime() > OFFICIAL_EVIDENCE_MAX_AGE_DAYS * 864e5) return null
  const active = o.status === "active" && !!o.expires_at && new Date(o.expires_at).getTime() > Date.now()
  return { ...o, active }
}

/* ---------------------------------------------------------------- requirements and checks */

type Ctx = { policy: Policy; country: CountryConfigT; v: any; docs: any[]; tenant: any }

export function evaluate(ctx: Ctx, applicantPhone: string | null) {
  const { country, v, docs, tenant } = ctx
  const lt = country.licence_types.find((l) => l.key === v.licence_type)
  const registry = v.registry as { outcome?: string; records?: RegistryRecord[]; source?: any } | null
  const rec: RegistryRecord | null = registry?.outcome === "found" ? (registry.records ?? []).find((r) => !v.branch_number || r.branch_number === v.branch_number) ?? null : null
  const authoritative = registry?.source?.mode === "authorized_api"
  const activities: string[] = settingsOf(tenant).onboarding?.activities ?? []
  const checks: Record<string, { state: CheckState; detail: string }> = {}

  checks.licence_details = lt && v.registration_number ? { state: "pass", detail: "Licence type and number provided." } : { state: "fail", detail: "Choose the licence type and enter the registration number." }
  if (v.registration_number && isTestRegistration(v.registration_number) && !isTestBusiness(tenant)) checks.licence_details = { state: "fail", detail: "Test registration numbers cannot verify a real business." }

  if (!lt?.registry) checks.licence_valid = { state: "manual", detail: "Checked from the licence certificate." }
  else if (!registry) checks.licence_valid = { state: "pending", detail: "Registry not checked yet." }
  else if (registry.outcome === "found" && authoritative) checks.licence_valid = rec ? { state: "pass", detail: `Found in ${registry.source?.name}.` } : { state: "fail", detail: "The branch number does not match the registry." }
  else if (registry.outcome === "not_found" && authoritative) checks.licence_valid = { state: "fail", detail: "The registration number was not found in the official registry." }
  else checks.licence_valid = { state: "manual", detail: registry.outcome === "unavailable" ? "Registry unavailable; checked from the certificate." : "Checked by the Sedra team from the certificate." }

  const official = officialEvidence(v)
  if (official) {
    checks.licence_valid = { state: "pass", detail: `Confirmed on the official register (${official.method}) by a reviewer.` }
  }
  if (official) {
    checks.registration_active = official.active ? { state: "pass", detail: "The official register shows the registration active." } : { state: "fail", detail: `The official register shows the registration ${official.status}.` }
    checks.activities_licensed = rec && authoritative ? checks.activities_licensed ?? { state: "manual", detail: "Checked from the certificate (licensed activities)." } : { state: "manual", detail: "Checked from the certificate (licensed activities)." }
    checks.authority = { state: "manual", detail: "Authority to represent the business is checked from the documents." }
  } else if (rec && authoritative) {
    const notExpired = !rec.expires_at || new Date(rec.expires_at).getTime() > Date.now()
    checks.registration_active = rec.status === "active" && notExpired ? { state: "pass", detail: "Registration is active." } : { state: "fail", detail: `Registration is ${rec.status === "active" ? "expired" : rec.status}.` }
    const wanted = country.activities.filter((a) => activities.includes(a.key))
    const names = (rec.activities ?? []).map((a) => String(a?.name ?? "").toLowerCase())
    const unmatched = wanted.filter((a) => !a.registry_keywords.some((k) => names.some((n) => n.includes(k.toLowerCase()))))
    checks.activities_licensed = !wanted.length ? { state: "manual", detail: "No business activities chosen yet." } : unmatched.length ? { state: "manual", detail: `Not clearly licensed for: ${unmatched.map((a) => a.name.en).join(", ")}.` } : { state: "pass", detail: "Chosen activities match the licensed activities." }
    const listed = (rec.listed_people ?? []) as any[]
    checks.authority = applicantPhone && listed.some((p) => p.phone_e164 === applicantPhone && ["owner", "partner", "authorized_signatory"].includes(p.role))
      ? { state: "pass", detail: "Applicant's verified mobile is listed in the registry as an owner, partner or signatory." }
      : { state: "manual", detail: "Authority to represent the business is checked from the documents." }
  } else {
    checks.registration_active = { state: "manual", detail: "Checked from the certificate (status and expiry date)." }
    checks.activities_licensed = { state: "manual", detail: "Checked from the certificate (licensed activities)." }
    checks.authority = { state: "manual", detail: "Authority to represent the business is checked from the documents." }
  }
  checks.declaration = v.authority?.declaration_accepted_at && v.authority?.role ? { state: "pass", detail: "Declaration accepted." } : { state: "fail", detail: "Confirm your role and accept the declaration." }

  // Documents: only what the failed or manual checks need (collect only necessary information).
  const need = new Set<string>()
  if (checks.licence_valid.state !== "pass" || checks.registration_active.state !== "pass" || checks.activities_licensed.state !== "pass") for (const d of lt?.documents ?? []) need.add(d)
  if (checks.authority.state !== "pass") for (const d of country.authority_documents[v.authority?.role ?? "owner_or_partner"] ?? []) need.add(d)
  for (const a of country.activities.filter((x) => activities.includes(x.key))) for (const d of a.documents) need.add(d)
  const requested: string[] = v.status === "info_required" ? v.info_request?.documents ?? [] : []
  for (const d of requested) need.add(d)
  const current = (key: string) => docs.find((d) => d.requirement_key === key && ["uploaded", "accepted"].includes(d.status)) ?? null
  const requirements = [...need].map((key) => {
    const def = country.documents.find((d) => d.key === key)
    const doc = current(key)
    return { key, name: def?.name ?? { en: key, ar: key }, description: def?.description ?? null, formats: def?.formats ?? ["application/pdf", "image/jpeg", "image/png"], max_bytes: MAX_DOC, required: true, requested_by_reviewer: requested.includes(key), provided: !!doc, document_id: doc?.id ?? null, document_status: doc?.status ?? null }
  })
  const missing = requirements.filter((r) => !r.provided).map((r) => r.key)
  const blocking = Object.entries(checks).filter(([, x]) => x.state === "fail").map(([k]) => k)
  const autoApprovable = !blocking.length && !missing.length && Object.values(checks).every((x) => x.state === "pass")
  return { checks, requirements, missing_documents: missing, blocking_checks: blocking, auto_approvable: autoApprovable, record: rec }
}

async function context(c: C, tenantId: string) {
  const policy = await getPolicy(c)
  const v = await verificationOf(c, tenantId)
  const country = countryOf(policy, v.country_code)
  if (!country) throw new FouladError("conflict", "This business's country is not configured for verification", { reason: "country_not_supported" })
  const docs = await svc(c).listVerificationDocuments({ verification_id: v.id }, { take: 100, order: { created_at: "DESC" } })
  const tenant = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  return { policy, country, v, docs, tenant }
}

async function ownerPhone(c: C, tenantId: string) {
  const [o] = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: "owner" }, { take: 1, order: { created_at: "ASC" } })
  return o ? (await activePhone(c, o.actor_id))?.phone_e164 ?? null : null
}

/* ---------------------------------------------------------------- commercial state */

/**
 * Whether the business may take NEW commercial transactions (orders, checkout, payments, reservations) on any
 * channel. A tenant whose status is not "active" (suspended) never can (reason business_suspended). Existing orders, fulfilment, refunds, customers and records are never affected.
 */
export async function commercialState(c: C, tenantOrId: any) {
  const tenant = typeof tenantOrId === "string" ? await c.resolve(TENANT_MODULE).retrieveTenant(tenantOrId) : tenantOrId
  const policy = await getPolicy(c)
  const [v] = await svc(c).listBusinessVerifications({ tenant_id: tenant.id }, { take: 1 })
  const status = v?.status ?? "not_started"
  const s = settingsOf(tenant)
  const selfService = s.onboarding?.self_service === true
  const base = { verification_status: status, grace_until: v?.grace_until ?? null, enforcement: policy.verification_enforcement }
  // A suspended business (or any status that is not exactly "active") takes no new transactions on any channel, whatever its
  // verification says; test businesses included. Fails closed. Checked before every other rule.
  if (tenant.status !== "active") return { ...base, can_transact: false, reason: "business_suspended" }
  if (isTestBusiness(tenant) && s.verification_gate_test !== true) return { ...base, can_transact: true, reason: "test_business" }
  if (policy.verification_enforcement === "off") return { ...base, can_transact: true, reason: "enforcement_off" }
  if (policy.verification_enforcement === "new_businesses" && !selfService) return { ...base, can_transact: true, reason: "existing_business_transition" }
  if (policy.verification_enforcement === "all" && !selfService && policy.legacy_verification_deadline && Date.now() < new Date(policy.legacy_verification_deadline).getTime() && !["suspended", "revoked", "rejected"].includes(status)) {
    return { ...base, can_transact: true, reason: "existing_business_transition", transition_deadline: policy.legacy_verification_deadline }
  }
  if (status === "verified" || status === "expiring_soon") return { ...base, can_transact: true, reason: "verified" }
  if (status === "expired" && v?.grace_until && new Date(v.grace_until).getTime() > Date.now()) return { ...base, can_transact: true, reason: "licence_grace_period" }
  return { ...base, can_transact: false, reason: status === "expired" ? "licence_expired" : status === "suspended" || status === "revoked" ? `verification_${status}` : "business_not_verified" }
}

/** Throws the uniform error every sales channel returns for a business that may not take new transactions. */
export async function assertCanTransact(c: C, tenantOrId: any, channel: string) {
  const st = await commercialState(c, tenantOrId)
  if (st.can_transact) return st
  throw new FouladError("forbidden", "This business is not accepting orders, payments or reservations yet.", { reason: st.reason, code: "business_not_commercially_active", channel, verification_status: st.verification_status })
}

/* ---------------------------------------------------------------- merchant actions */

export async function verificationView(c: C, tenantId: string, opts: { forAdmin?: boolean } = {}) {
  const ctx = await context(c, tenantId)
  const ev = evaluate(ctx, await ownerPhone(c, tenantId))
  const { v, docs, country } = ctx
  const lt = country.licence_types.find((l) => l.key === v.licence_type)
  const history = await svc(c).listVerificationEvents({ verification_id: v.id }, { take: 50, order: { created_at: "DESC" } })
  return {
    tenant_id: tenantId, status: v.status, country: v.country_code, licence_type: v.licence_type, registration_number: v.registration_number, branch_number: v.branch_number,
    legal_name_en: v.legal_name_en, legal_name_ar: v.legal_name_ar, legal_entity_type: v.legal_entity_type,
    registry: v.registry ? { outcome: v.registry.outcome, source: v.registry.source, checked_at: v.registry_checked_at, record: ev.record } : null,
    official_registry_url: officialRegistryUrl(lt?.registry),
    official_evidence: v.registry_override ? { status: v.registry_override.status, expires_at: v.registry_override.expires_at, method: v.registry_override.method, recorded_at: v.registry_override.recorded_at, current: !!officialEvidence(v), ...(opts.forAdmin ? { reference: v.registry_override.reference, recorded_by: v.registry_override.recorded_by, supporting_document_id: v.registry_override.supporting_document_id } : {}) } : null,
    authority: v.authority ? { role: v.authority.role, declaration_accepted_at: v.authority.declaration_accepted_at } : null,
    checks: ev.checks, requirements: ev.requirements, missing_documents: ev.missing_documents, blocking_checks: ev.blocking_checks,
    can_submit: EDITABLE.has(v.status) && !ev.blocking_checks.length && !ev.missing_documents.length,
    editable: EDITABLE.has(v.status),
    info_request: v.status === "info_required" ? v.info_request : null,
    decision: v.decided_at ? { decided_at: v.decided_at, reason: v.decision_reason, ...(opts.forAdmin ? { decided_by: v.decided_by } : {}) } : null,
    licence_expires_at: v.licence_expires_at, grace_until: v.grace_until, verified_at: v.verified_at, last_verified_at: v.last_verified_at, submitted_at: v.submitted_at,
    documents: docs.filter((d: any) => d.status !== "superseded" || opts.forAdmin).map((d: any) => ({ id: d.id, requirement_key: d.requirement_key, status: d.status, content_type: d.content_type, size: d.size, filename: d.filename, uploaded_at: d.created_at, review_note: d.review_note })),
    history: history.map((h: any) => ({ kind: h.kind, from: h.from_status, to: h.to_status, at: h.created_at, actor_type: h.actor_type, reason: h.reason, ...(opts.forAdmin ? { actor_id: h.actor_id, evidence: h.evidence } : {}) })),
    commercial: await commercialState(c, ctx.tenant),
    fee: { amount: "0", note: "Business verification, including manual review, is free." },
  }
}

const assertOwner = (actor: Actor, tenantId: string) => {
  if (!actor.platformAdmin && roleIn(actor, tenantId) !== "owner") throw new FouladError("forbidden", "Only the business owner can change business verification", { reason: "owner_only" })
  if (actor.type !== "user") throw new FouladError("forbidden", "Business verification is completed by a person in the Sedra app", { reason: "human_only" })
}

/** Licence details, role and declaration (owner). Runs a registry lookup to prefill registered details. */
export async function updateDetails(c: C, actor: Actor, tenantId: string, b: { country?: string; licence_type?: string; registration_number?: string; branch_number?: string | null; authority_role?: (typeof AUTHORITY_ROLES)[number]; accept_declaration?: boolean; legal_name_en?: string | null; legal_name_ar?: string | null }) {
  assertOwner(actor, tenantId)
  const ctx = await context(c, tenantId)
  let { v } = ctx
  if (!EDITABLE.has(v.status)) throw new FouladError("conflict", `Verification cannot be changed while it is ${v.status}`, { reason: "not_editable", status: v.status })
  const country = b.country ? countryOf(ctx.policy, b.country) : ctx.country
  if (!country) throw new FouladError("invalid_input", "This country is not supported", { reason: "country_not_supported" })
  const patch: any = { country_code: country.code }
  let lookup: LookupResult | null = null
  const licenceType = b.licence_type ?? v.licence_type
  const reg = b.registration_number ?? v.registration_number
  const branch = b.branch_number !== undefined ? b.branch_number : v.branch_number
  if (b.licence_type !== undefined || b.registration_number !== undefined || b.branch_number !== undefined) {
    if (!licenceType || !reg) throw new FouladError("invalid_input", "Choose the licence type and enter the registration number", { reason: "licence_details_required" })
    if (isTestRegistration(String(reg)) && !isTestBusiness(ctx.tenant)) throw new FouladError("invalid_input", "Enter the registration number as it appears on the certificate", { reason: "invalid_registration_number" })
    lookup = await lookupRegistration(c, { country: country.code, licence_type: licenceType, registration_number: reg, branch_number: branch }, actor.id, { noPaid: isTestBusiness(ctx.tenant) })
    Object.assign(patch, { licence_type: licenceType, registration_number: String(reg).trim(), branch_number: branch ? String(branch).trim() : null, registry: lookup, registry_source: lookup.source.provider, registry_checked_at: new Date(lookup.fetched_at) })
    const rec = lookup.outcome === "found" ? lookup.records.find((r) => !branch || r.branch_number === branch) ?? (lookup.records.length === 1 ? lookup.records[0] : null) : null
    if (rec) Object.assign(patch, { legal_name_en: rec.name_en, legal_name_ar: rec.name_ar, legal_entity_type: rec.legal_entity_type, licence_expires_at: rec.expires_at ? new Date(rec.expires_at) : null, branch_number: patch.branch_number ?? rec.branch_number })
  }
  if (!(lookup?.outcome === "found" && lookup.source.mode === "authorized_api")) {
    // Without authoritative registry data the applicant types the registered names (checked against the certificate).
    if (b.legal_name_en !== undefined) patch.legal_name_en = b.legal_name_en?.trim() || null
    if (b.legal_name_ar !== undefined) patch.legal_name_ar = b.legal_name_ar?.trim() || null
  }
  if (b.authority_role || b.accept_declaration) {
    const role = b.authority_role ?? v.authority?.role
    if (!role) throw new FouladError("invalid_input", "Choose your role in the business", { reason: "authority_role_required" })
    patch.authority = { role, declaration_accepted_at: b.accept_declaration ? new Date().toISOString() : v.authority?.declaration_accepted_at ?? null, declared_by: actor.id, declaration_version: "2026-11-29" }
  }
  const to = v.status === "not_started" || v.status === "rejected" ? "in_progress" : v.status
  v = await transition(c, v, to, "details_updated", { type: actor.platformAdmin ? "platform_admin" : "user", id: actor.id }, patch, null, lookup ? { registry_outcome: lookup.outcome, source: lookup.source.provider } : null)
  return { verification: await verificationView(c, tenantId), lookup }
}

export async function uploadDocument(c: C, actor: Actor, tenantId: string, b: { requirement_key: string; data_base64: string; filename?: string }) {
  assertOwner(actor, tenantId)
  const ctx = await context(c, tenantId)
  if (!EDITABLE.has(ctx.v.status)) throw new FouladError("conflict", `Documents cannot be added while verification is ${ctx.v.status}`, { reason: "not_editable" })
  const def = ctx.country.documents.find((d) => d.key === b.requirement_key)
  if (!def) throw new FouladError("invalid_input", "Unknown document type", { reason: "unknown_requirement" })
  const buf = Buffer.from(String(b.data_base64 ?? ""), "base64")
  if (!buf.length || buf.length > MAX_DOC) throw new FouladError("invalid_input", "The document must be a file of at most 5 MB", { reason: "document_size" })
  const kind = DOC_KINDS.find(([, ok]) => ok(buf))?.[0]
  if (!kind || !def.formats.includes(kind as any)) throw new FouladError("invalid_input", "The document must be a PDF, JPEG or PNG file", { reason: "document_type" })
  const s = svc(c)
  const previous = ctx.docs.filter((d: any) => d.requirement_key === b.requirement_key && d.status === "uploaded")
  const aad = `verification-document:${tenantId}:${b.requirement_key}`
  const box = seal({ data: buf.toString("base64") }, aad)
  const doc = await s.createVerificationDocuments({
    verification_id: ctx.v.id, tenant_id: tenantId, requirement_key: b.requirement_key, status: "uploaded", content_type: kind, size: buf.length,
    sha256: crypto.createHash("sha256").update(buf).digest("hex"), filename: b.filename?.replace(/[^\w.\- ]/g, "_").slice(0, 120) ?? null, sealed: box.box, key_id: box.key_id,
    uploaded_by: actor.id, retention_until: new Date(Date.now() + def.retention_days * 864e5),
  })
  if (previous.length) await s.updateVerificationDocuments(previous.map((d: any) => ({ id: d.id, status: "superseded" })))
  await transition(c, ctx.v, ctx.v.status === "not_started" ? "in_progress" : null, "document_uploaded", { type: "user", id: actor.id }, {}, null, { requirement_key: b.requirement_key, document_id: doc.id, sha256: doc.sha256 })
  return { document: { id: doc.id, requirement_key: doc.requirement_key, status: doc.status, content_type: doc.content_type, size: doc.size, filename: doc.filename } }
}

/** Submit (or resubmit) for verification. Automatic approval only when everything passes; otherwise manual review. */
export async function submitVerification(c: C, actor: Actor, tenantId: string) {
  assertOwner(actor, tenantId)
  const ctx = await context(c, tenantId)
  const { v } = ctx
  if (!EDITABLE.has(v.status)) throw new FouladError("conflict", `Verification is ${v.status}`, { reason: "not_editable", status: v.status })
  const ev = evaluate(ctx, await ownerPhone(c, tenantId))
  if (ev.blocking_checks.length || ev.missing_documents.length) {
    throw new FouladError("invalid_input", "Complete the missing details and documents first", { reason: "verification_incomplete", blocking_checks: ev.blocking_checks, missing_documents: ev.missing_documents })
  }
  // Another business already holds (or is verifying) the same registration: never automatic; manual review decides.
  const same = await svc(c).listBusinessVerifications({ country_code: v.country_code, registration_number: v.registration_number, branch_number: v.branch_number, status: ["submitted", "under_review", "verified", "expiring_soon", "info_required"] }, { take: 20 })
  const others = same.filter((x: any) => x.tenant_id !== tenantId)
  const ownersOfOthers = new Set<string>()
  for (const o of others) for (const m of await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: o.tenant_id, actor_type: "user", role: "owner" }, { take: 10 })) ownersOfOthers.add(m.actor_id)
  const claimedElsewhere = others.length > 0 && !ownersOfOthers.has(actor.id)
  const who = { type: "user" as const, id: actor.id }
  const resubmission = v.status === "info_required"
  const evidence = { checks: ev.checks, registry_outcome: v.registry?.outcome ?? null, claimed_by_other_business: claimedElsewhere, other_business_count: others.length }
  let row = await transition(c, v, "submitted", resubmission ? "resubmitted" : "submitted", who, { submitted_at: new Date(), submitted_by: actor.id, checks: ev.checks, info_request: resubmission ? { ...v.info_request, answered_at: new Date().toISOString() } : v.info_request }, null, evidence)
  if (ev.auto_approvable && !claimedElsewhere) {
    const rec = ev.record
    row = await transition(c, row, "verified", "auto_approved", { type: "system", id: null }, {
      verified_at: v.verified_at ?? new Date(), last_verified_at: new Date(), decided_by: "system:automatic", decided_at: new Date(), decision_reason: "All automatic checks passed.",
      licence_expires_at: rec?.expires_at ? new Date(rec.expires_at) : v.licence_expires_at, grace_until: null, expiry_notified: null,
    }, "All automatic checks passed.", evidence)
    await notifyVerification(c, tenantId, "verified")
  } else {
    await notifyReviewers(c, tenantId, resubmission ? "resubmitted" : "submitted")
  }
  // The owner answered the information request: that notification no longer requires action (CORE-105).
  await resolveNotificationActions(c, [`business_verification:${tenantId}`])
  return verificationView(c, tenantId)
}

/* ---------------------------------------------------------------- documents: signed links */

const linkKey = () => crypto.createHmac("sha256", process.env.APP_JWT_SECRET || process.env.JWT_SECRET || "dev-only-jwt_secret").update("sedra-verification-document-link").digest()
const LINK_TTL_S = 300

/** Short-lived (5 minutes) signed link to a private verification document, for the owner or a Platform Admin reviewer. */
export async function documentLink(c: C, actor: Actor & { qaReviewer?: boolean }, tenantId: string, documentId: string, baseUrl: string) {
  if (!actor.platformAdmin && !actor.qaReviewer) assertOwner(actor, tenantId)
  const [d] = await svc(c).listVerificationDocuments({ id: documentId, tenant_id: tenantId }, { take: 1 })
  if (!d) throw new FouladError("not_found", "Document not found")
  const payload = Buffer.from(JSON.stringify({ d: d.id, t: tenantId, u: actor.id, e: Math.floor(Date.now() / 1000) + LINK_TTL_S })).toString("base64url")
  const sig = crypto.createHmac("sha256", linkKey()).update(payload).digest("base64url")
  await svc(c).createVerificationEvents({ verification_id: d.verification_id, tenant_id: tenantId, kind: "document_link_issued", from_status: null, to_status: null, actor_type: actor.platformAdmin ? "platform_admin" : "user", actor_id: actor.qaReviewer && !actor.platformAdmin ? `qa_reviewer:${actor.id}` : actor.id, reason: null, evidence: { document_id: d.id } as any })
  return { url: `${baseUrl.replace(/\/$/, "")}/sedra/app/verification-documents/${payload}.${sig}`, expires_in: LINK_TTL_S }
}

export async function documentByLink(c: C, token: string) {
  const [payload, sig] = String(token ?? "").split(".")
  const expected = payload ? crypto.createHmac("sha256", linkKey()).update(payload).digest("base64url") : ""
  if (!payload || !sig || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) throw new FouladError("not_found", "Link not found")
  const p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
  if (p.e < Date.now() / 1000) throw new FouladError("unauthenticated", "This link expired. Open the document again.", { reason: "link_expired" })
  const [d] = await svc(c).listVerificationDocuments({ id: p.d, tenant_id: p.t }, { take: 1 })
  if (!d) throw new FouladError("not_found", "Link not found")
  const data = open(d.sealed, d.key_id, `verification-document:${d.tenant_id}:${d.requirement_key}`).data
  return { content_type: d.content_type, filename: d.filename, body: Buffer.from(data, "base64") }
}

/* ---------------------------------------------------------------- Platform Admin review */

export async function reviewQueue(c: C, q: { status?: string[]; country?: string; q?: string; limit?: number; offset?: number }) {
  const s = svc(c)
  const filter: any = { status: q.status?.length ? q.status : ["submitted", "under_review", "info_required"] }
  if (q.country) filter.country_code = q.country
  if (q.q) {
    const tenants = await c.resolve(TENANT_MODULE).listTenants({ $or: [{ name: { $ilike: `%${q.q}%` } }, { handle: { $ilike: `%${q.q}%` } }] }, { take: 200 })
    filter.$or = [{ tenant_id: tenants.map((t: any) => t.id) }, { registration_number: q.q }, { legal_name_en: { $ilike: `%${q.q}%` } }]
  }
  const limit = Math.min(q.limit ?? 25, 100)
  const [rows, count] = await s.listAndCountBusinessVerifications(filter, { take: limit, skip: q.offset ?? 0, order: { submitted_at: "ASC" } })
  const all = await s.listBusinessVerifications({}, { take: 10000, select: ["status"] })
  const counts: Record<string, number> = {}
  for (const r of all) counts[r.status] = (counts[r.status] ?? 0) + 1
  const ids = rows.map((r: any) => r.tenant_id)
  const tenants = ids.length ? await c.resolve(TENANT_MODULE).listTenants({ id: ids }, { take: ids.length }) : []
  return {
    items: rows.map((r: any) => {
      const t = tenants.find((x: any) => x.id === r.tenant_id)
      return { tenant_id: r.tenant_id, business_name: t?.name ?? null, handle: t?.handle ?? null, is_test_business: t ? isTestBusiness(t) : false, status: r.status, country: r.country_code, licence_type: r.licence_type, registration_number: r.registration_number, branch_number: r.branch_number, legal_name_en: r.legal_name_en, submitted_at: r.submitted_at, registry_outcome: r.registry?.outcome ?? null }
    }),
    count, limit, offset: q.offset ?? 0, counts,
  }
}

const DISABLING_DECISIONS = new Set(["suspend", "revoke", "reject"])
export async function adminDecide(c: C, actor: Actor & { qaReviewer?: boolean }, tenantId: string, b: { decision: "start_review" | "approve" | "reject" | "request_info" | "suspend" | "revoke" | "reinstate" | "record_registry_evidence"; registry_evidence?: { attested: true; method: "sijilat_portal" | "sijilat_certificate_qr"; reference: string; status: "active" | "expired" | "cancelled" | "suspended" | "inactive"; expires_at?: string | null; supporting_document_id?: string | null }; reason?: string | null; documents?: string[]; message?: string | null; licence_expires_at?: string | null; legal_name_en?: string | null; legal_name_ar?: string | null; document_reviews?: Array<{ id: string; status: "accepted" | "rejected"; note?: string | null }> }) {
  if (!actor.platformAdmin && !actor.qaReviewer) throw new FouladError("forbidden", "Platform Admin only")
  // Permanent QA businesses: a QA reviewer can never disable them (suspend, revoke, reject). Platform admins decide.
  if (!actor.platformAdmin && DISABLING_DECISIONS.has(b.decision)) await assertNotPermanentQa(c, await c.resolve(TENANT_MODULE).retrieveTenant(tenantId), `verification.${b.decision}`, `qa_reviewer:${actor.id}`)
  const ctx = await context(c, tenantId)
  if (actor.qaReviewer && !actor.platformAdmin && !isTestBusiness(ctx.tenant)) throw new FouladError("forbidden", "QA reviewers can only review test businesses", { reason: "qa_test_business_only" })
  const { v } = ctx
  const who = { type: (actor.platformAdmin ? "platform_admin" : "user") as "platform_admin" | "user", id: actor.platformAdmin ? actor.id : `qa_reviewer:${actor.id}` }
  const s = svc(c)
  for (const r of b.document_reviews ?? []) {
    const d = ctx.docs.find((x: any) => x.id === r.id)
    if (!d) throw new FouladError("invalid_input", `Unknown document ${r.id}`, { reason: "unknown_document" })
    await s.updateVerificationDocuments({ id: d.id, status: r.status, reviewed_by: actor.id, review_note: r.note ?? null })
  }
  const reason = b.reason?.trim() || null
  const need = (states: string[]) => { if (!states.includes(v.status)) throw new FouladError("conflict", `Cannot ${b.decision.replace("_", " ")} while verification is ${v.status}`, { reason: "invalid_transition", status: v.status }) }
  let row
  switch (b.decision) {
    case "record_registry_evidence": {
      // Audited reviewer attestation of the OFFICIAL register. A document can be linked as support but is never
      // sufficient by itself: the reviewer must attest that they checked the official source.
      const e = b.registry_evidence
      if (!e || e.attested !== true) throw new FouladError("invalid_input", "Attest that you checked the official register", { reason: "attestation_required" })
      if (!reason) throw new FouladError("invalid_input", "Give the reason", { reason: "reason_required" })
      if (!v.registration_number) throw new FouladError("conflict", "No registration number to confirm", { reason: "licence_details_required" })
      if (e.status === "active" && !(e.expires_at && new Date(e.expires_at).getTime() > Date.now())) throw new FouladError("invalid_input", "An active registration needs its future expiry date from the official register", { reason: "expiry_required" })
      if (e.supporting_document_id && !ctx.docs.some((d: any) => d.id === e.supporting_document_id)) throw new FouladError("invalid_input", "Unknown supporting document", { reason: "unknown_document" })
      const override = { attested: true, method: e.method, reference: String(e.reference).slice(0, 200), status: e.status, expires_at: e.expires_at ?? null, supporting_document_id: e.supporting_document_id ?? null, recorded_by: who.id, recorded_at: new Date().toISOString(), registration_number: v.registration_number, branch_number: v.branch_number }
      row = await transition(c, v, null, "official_registry_evidence_recorded", who, { registry_override: override }, reason, { official_evidence: override, third_party_registry: v.registry ? { outcome: v.registry.outcome, provider: v.registry.source?.provider, checked_at: v.registry_checked_at } : null })
      break
    }
    case "start_review":
      need(["submitted"])
      row = await transition(c, v, "under_review", "review_started", who)
      break
    case "approve": {
      need(["submitted", "under_review"])
      if (ctx.tenant && v.registration_number && isTestRegistration(v.registration_number) && !isTestBusiness(ctx.tenant)) throw new FouladError("conflict", "Test registration numbers cannot verify a real business", { reason: "test_registration" })
      let expires = b.licence_expires_at ? new Date(b.licence_expires_at) : v.licence_expires_at ? new Date(v.licence_expires_at) : null
      // A registered licence is re-checked against the registry at approval. Manual review can never approve a
      // registration that the registry shows expired, deactivated or missing, nor one previously seen as not active
      // without fresh authoritative evidence that it was renewed.
      const regEvidence = await registryAtApproval(c, ctx, actor.id)
      if (regEvidence.expires_at) expires = new Date(regEvidence.expires_at)
      if (!expires) throw new FouladError("invalid_input", "Enter the licence expiry date from the certificate", { reason: "licence_expiry_required" })
      if (expires.getTime() <= Date.now()) throw new FouladError("invalid_input", "The licence has already expired", { reason: "licence_expired" })
      row = await transition(c, v, "verified", "approved", who, {
        verified_at: v.verified_at ?? new Date(), last_verified_at: new Date(), decided_by: actor.id, decided_at: new Date(), decision_reason: reason, licence_expires_at: expires, grace_until: null, expiry_notified: null, info_request: null,
        ...(b.legal_name_en !== undefined ? { legal_name_en: b.legal_name_en } : {}), ...(b.legal_name_ar !== undefined ? { legal_name_ar: b.legal_name_ar } : {}),
        ...(regEvidence.snapshot ? { registry: regEvidence.snapshot, registry_source: regEvidence.snapshot.source.provider, registry_checked_at: new Date(regEvidence.snapshot.fetched_at) } : {}),
      }, reason, { document_reviews: b.document_reviews ?? [], checks: evaluate(ctx, null).checks, registry_at_approval: regEvidence.summary })
      break
    }
    case "reject":
      need(["submitted", "under_review", "info_required"])
      if (!reason) throw new FouladError("invalid_input", "Give the reason for rejecting", { reason: "reason_required" })
      row = await transition(c, v, "rejected", "rejected", who, { decided_by: actor.id, decided_at: new Date(), decision_reason: reason }, reason)
      break
    case "request_info": {
      need(["submitted", "under_review"])
      const docs = (b.documents ?? []).filter((k) => ctx.country.documents.some((d) => d.key === k))
      if (!docs.length && !b.message?.trim()) throw new FouladError("invalid_input", "Say what is needed (documents or a message)", { reason: "request_details_required" })
      row = await transition(c, v, "info_required", "info_requested", who, { info_request: { documents: docs, message: b.message?.trim() ?? null, requested_at: new Date().toISOString(), requested_by: actor.id }, decided_by: actor.id, decided_at: new Date(), decision_reason: reason }, reason ?? b.message ?? null)
      break
    }
    case "suspend":
    case "revoke":
      if (!reason) throw new FouladError("invalid_input", "Give the reason", { reason: "reason_required" })
      row = await transition(c, v, b.decision === "suspend" ? "suspended" : "revoked", b.decision === "suspend" ? "suspended" : "revoked", who, { decided_by: actor.id, decided_at: new Date(), decision_reason: reason }, reason)
      break
    case "reinstate":
      need(["suspended"])
      row = await transition(c, v, v.licence_expires_at && new Date(v.licence_expires_at).getTime() < Date.now() ? "expired" : "verified", "reinstated", who, { decided_by: actor.id, decided_at: new Date(), decision_reason: reason }, reason)
      break
  }
  // A reviewer decided: the admins' "to review" notifications no longer require action (CORE-105).
  if (b.decision !== "start_review" && b.decision !== "record_registry_evidence") await resolveNotificationActions(c, [`verification_review:${tenantId}`])
  await notifyVerification(c, tenantId, row.status)
  return verificationView(c, tenantId, { forAdmin: true })
}

/** Registry evidence at approval time (see adminDecide "approve"). Throws when approval must be refused. */
async function registryAtApproval(c: C, ctx: any, reviewerId: string) {
  const { v, country } = ctx
  const lt = country.licence_types.find((l: any) => l.key === v.licence_type)
  if (!lt?.registry || !v.registration_number) return { expires_at: null as string | null, snapshot: null as any, summary: { checked: false, reason: "no_registry_for_licence_type" } }
  const now = Date.now()
  const pick = (records: RegistryRecord[] = []) => records.find((r) => !v.branch_number || r.branch_number === v.branch_number) ?? null
  const lapsed = (r: RegistryRecord | null) => !!r && (r.status !== "active" || !r.expires_at || new Date(r.expires_at).getTime() <= now)
  const prior = v.registry?.source?.mode === "authorized_api" && v.registry?.outcome === "found" ? pick(v.registry.records) : null
  const fresh = await lookupRegistration(c, { country: v.country_code, licence_type: v.licence_type, registration_number: v.registration_number, branch_number: v.branch_number }, `reviewer:${reviewerId}`, { fresh: true, live: true, noPaid: isTestBusiness(ctx.tenant) })
  const authoritative = fresh.source.mode === "authorized_api"
  const rec = authoritative && fresh.outcome === "found" ? pick(fresh.records) : null
  const summary = { checked: true, outcome: fresh.outcome, provider: fresh.source.provider, authoritative, status: rec?.status ?? null, expires_at: rec?.expires_at ?? null, fetched_at: fresh.fetched_at, prior_status: prior?.status ?? null }
  // Official register evidence (reviewer-attested, audited, recent) prevails over third-party data both ways.
  const official = officialEvidence(v)
  if (official) {
    const s2 = { ...summary, official_evidence: { status: official.status, expires_at: official.expires_at, method: official.method, reference: official.reference, recorded_at: official.recorded_at }, resolved_by: "official_registry_evidence" }
    if (!official.active) throw new FouladError("conflict", "The official register shows this registration is not active.", { reason: "registration_not_active", registry: s2 })
    return { expires_at: official.expires_at as string, snapshot: rec && !lapsed(rec) ? fresh : null, summary: s2 }
  }
  if (authoritative && fresh.outcome === "not_found") throw new FouladError("conflict", "The registry has no record of this registration", { reason: "registration_not_found", registry: summary })
  if (authoritative && fresh.outcome === "found" && !rec) throw new FouladError("conflict", "The registry has no record of this branch", { reason: "registration_not_found", registry: summary })
  if (rec && lapsed(rec)) throw new FouladError("conflict", "The registry shows this registration is not active (expired, deactivated or cancelled). It cannot be approved until the registry shows it renewed.", { reason: "registration_not_active", registry: summary })
  if (!rec && lapsed(prior)) throw new FouladError("conflict", "The registry last showed this registration as not active, and its renewal cannot be confirmed right now. Approval needs authoritative evidence of renewal.", { reason: "renewal_not_evidenced", registry: summary })
  return { expires_at: rec?.expires_at ?? null, snapshot: rec ? fresh : null, summary }
}

/* ---------------------------------------------------------------- expiry and renewal (scheduled) */

/** Daily: advance expiry states, send advance notices once per threshold, apply grace periods, recheck registries. */
export async function processExpiries(c: C, now = new Date(), only?: { tenantIds?: string[] }) {
  const policy = await getPolicy(c)
  const s = svc(c)
  const rows = await s.listBusinessVerifications({ status: ["verified", "expiring_soon", "expired"], licence_expires_at: { $ne: null }, ...(only?.tenantIds ? { tenant_id: only.tenantIds } : {}) }, { take: 5000 })
  const out = { expiring_soon: 0, expired: 0, renewed: 0, notices: 0, skipped_permanent_qa: 0 }
  // Test businesses never trigger paid registry rechecks.
  const tenantRows = rows.length ? await c.resolve(TENANT_MODULE).listTenants({ id: [...new Set(rows.map((r: any) => r.tenant_id))] }, { take: 5000 }) : []
  const testIds = new Set<string>(tenantRows.filter((t: any) => isTestBusiness(t)).map((t: any) => t.id))
  // Permanent QA businesses are never expired (disabled) by this job or the QA expiry path; the refusal is logged.
  const permanent = new Map<string, any>(tenantRows.filter((t: any) => isPermanentQaBusiness(t)).map((t: any) => [t.id, t]))
  for (const v of rows) {
    const country = countryOf(policy, v.country_code)
    if (!country) continue
    let exp = new Date(v.licence_expires_at)
    // Authorized registry recheck near or after expiry: a renewed licence restores the business automatically.
    if (exp.getTime() - now.getTime() < Math.max(...country.expiry_notice_days, 1) * 864e5 && v.licence_type && v.registration_number) {
      const lt = country.licence_types.find((l) => l.key === v.licence_type)
      if (lt?.registry) {
        try {
          const r = await lookupRegistration(c, { country: v.country_code, licence_type: v.licence_type, registration_number: v.registration_number, branch_number: v.branch_number }, null, { fresh: true, live: true, noPaid: testIds.has(v.tenant_id) })
          const rec = r.outcome === "found" && r.source.mode === "authorized_api" ? r.records.find((x) => !v.branch_number || x.branch_number === v.branch_number) : null
          if (rec?.status === "active" && rec.expires_at && new Date(rec.expires_at).getTime() > exp.getTime()) {
            await transition(c, v, "verified", "renewal_confirmed", { type: "system", id: null }, { licence_expires_at: new Date(rec.expires_at), last_verified_at: now, grace_until: null, expiry_notified: null, registry: r, registry_checked_at: now }, "Registry shows the renewed licence.")
            if (v.status !== "verified") await notifyVerification(c, v.tenant_id, "verified")
            out.renewed++
            continue
          }
        } catch {}
      }
    }
    const daysLeft = Math.ceil((exp.getTime() - now.getTime()) / 864e5)
    if (exp.getTime() <= now.getTime()) {
      if (v.status !== "expired" && permanent.has(v.tenant_id)) {
        // Logged once per business and licence date, not on every daily run.
        await logPermanentQaRefusalOnce(c, permanent.get(v.tenant_id), "verification.expire", "system:verification-expiry", `${v.id}:${exp.toISOString()}`)
        out.skipped_permanent_qa++
        continue
      }
      if (v.status !== "expired") {
        const grace = country.expiry_grace_days > 0 ? new Date(exp.getTime() + country.expiry_grace_days * 864e5) : null
        await transition(c, v, "expired", "licence_expired", { type: "system", id: null }, { grace_until: grace }, grace ? `Licence expired; legal grace period until ${grace.toISOString().slice(0, 10)}.` : "Licence expired.")
        await notifyVerification(c, v.tenant_id, "expired", grace ? { grace_until: grace.toISOString() } : {})
        out.expired++
      }
      continue
    }
    const threshold = [...country.expiry_notice_days].sort((a, b) => a - b).find((d) => daysLeft <= d)
    if (threshold !== undefined) {
      const sent: number[] = v.expiry_notified?.thresholds ?? []
      if (v.status === "verified") { await transition(c, v, "expiring_soon", "expiring_soon", { type: "system", id: null }, {}, `Licence expires in ${daysLeft} day(s).`); out.expiring_soon++ }
      if (!sent.includes(threshold)) {
        await s.updateBusinessVerifications({ id: v.id, expiry_notified: { thresholds: [...sent, threshold] } })
        await notifyVerification(c, v.tenant_id, "expiring_soon", { days_left: String(daysLeft) })
        out.notices++
      }
    }
  }
  return out
}

/* ---------------------------------------------------------------- public badge */

/** Privacy-safe public verification details (no documents, contacts, people or internal notes). */
export async function publicVerification(c: C, tenant: any) {
  const [v] = await svc(c).listBusinessVerifications({ tenant_id: tenant.id }, { take: 1 })
  const policy = await getPolicy(c)
  const status = v?.status ?? "not_started"
  const verified = status === "verified" || status === "expiring_soon"
  if (!verified) return { verified: false, status: status === "expired" || status === "suspended" || status === "revoked" ? status : "not_verified", badge: null }
  const country = countryOf(policy, v.country_code)
  const lt = country?.licence_types.find((l) => l.key === v.licence_type)
  return {
    verified: true,
    status: "verified",
    badge: { label: { en: "Sedra Verified Business", ar: "نشاط تجاري موثق من سيدرا" } },
    legal_name: { en: v.legal_name_en, ar: v.legal_name_ar },
    licence: { type: lt?.name ?? null, reference: v.registration_number ? `${v.registration_number}${v.branch_number ? `-${v.branch_number}` : ""}` : null },
    country: { code: v.country_code, name: country?.name ?? null },
    last_verified_at: v.last_verified_at ?? v.verified_at,
    official_registry_url: officialRegistryUrl(lt?.registry),
  }
}
