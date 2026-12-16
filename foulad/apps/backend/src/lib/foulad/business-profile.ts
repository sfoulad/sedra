import { z } from "zod"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { BUSINESS_MODULE } from "../../modules/business"
import { TENANT_MODULE } from "../../modules/tenant"
import { WEBSITE_MODULE } from "../../modules/website"
import { ONBOARDING_MODULE } from "../../modules/onboarding"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FouladError } from "./errors"
import { hasRole, type Actor } from "./authz"
import { INDUSTRIES } from "./business-modules"

/**
 * The central merchant business profile: one per business, the single source of truth for its public identity
 * (trading and legal name, legal entity type, commercial registration, registered address, public contact, opening
 * hours, brand assets, social links), with per-field provenance and verification status.
 *
 * Status of a field:
 * - "verified": legal identity from a completed business verification (verified or expiring_soon). Only the
 *   verification flow can produce it (recordVerifiedIdentity); nothing a person or an assistant enters is verified.
 * - "unverified": entered by the business (directly, or as an assistant proposal approved by a person).
 * - "lapsed": verified once, but the verification is no longer current (expired, suspended, revoked).
 * - "missing": no value.
 *
 * Read-time precedence (nothing is copied, so values cannot drift):
 * - legal identity: current verified snapshot > business-entered value > lapsed snapshot;
 * - public contact, opening hours, logo, favicon, social links: profile value > the website's own value (the legacy
 *   website `contact`, `branding.logo_url`/`favicon_url` and `social`, kept as a fallback, never migrated or erased);
 * - trading name: profile value > the website's store name > the business name (tenant name / settings.name_ar).
 *
 * Every field is optional: an incomplete profile never blocks checkout or publishing.
 */
type C = any

/* ---------------------------------------------------------------- input */

const Loc = (max: number) => z.object({ en: z.string().trim().min(1).max(max).optional(), ar: z.string().trim().min(1).max(max).optional() }).strict()
  .refine((v) => !!(v.en || v.ar), "Give the English or Arabic text (or null to clear)")
const Phone = z.string().trim().regex(/^\+?[0-9][0-9 ()-]{5,24}$/, "A phone number (digits, spaces, +, - and brackets)")
const AssetRef = z.object({ asset_id: z.string().regex(/^med_[A-Za-z0-9]{1,60}$/) }).strict()
export const SOCIAL_NETWORKS = ["instagram", "x", "facebook", "tiktok", "snapchat", "youtube", "linkedin", "whatsapp"] as const
const Social = z.array(z.object({ network: z.enum(SOCIAL_NETWORKS), url: z.string().url().max(2000).refine((u) => u.startsWith("https://"), "Only https URLs") }).strict()).max(10)

/** The fields business.profile.update accepts. Every key is optional; null clears a value. */
export const ProfilePatch = z.object({
  industry: z.enum(INDUSTRIES as any).nullable().optional(),
  // Added 2026-12-02 (additive, owner decision): the digits Arabic pages use. Western (0-9) is the default in English and
  // Arabic; "arab" keeps Arabic-Indic digits. Stored in the tenant settings; null returns to the default.
  numerals: z.enum(["latin", "arab"]).nullable().optional().describe("Digits on Arabic pages: latin (0-9, the default) or arab (Arabic-Indic)"),
  trading_name: Loc(80).nullable().optional(),
  legal_name: Loc(200).nullable().optional(),
  legal_entity_type: z.string().trim().min(1).max(80).nullable().optional(),
  cr_number: z.string().trim().regex(/^[A-Za-z0-9-]{1,30}$/, "Letters, digits and hyphens").nullable().optional(),
  cr_branch: z.string().trim().regex(/^[A-Za-z0-9-]{1,10}$/, "Letters, digits and hyphens").nullable().optional(),
  registered_address: Loc(300).nullable().optional(),
  contact: z.object({
    phone: Phone.nullable().optional(),
    whatsapp: Phone.nullable().optional(),
    email: z.string().trim().email().max(254).nullable().optional(),
    address: Loc(300).nullable().optional(),
  }).strict().optional(),
  opening_hours: Loc(500).nullable().optional(),
  logo: AssetRef.nullable().optional(),
  favicon: AssetRef.nullable().optional(),
  social: Social.nullable().optional(),
}).strict().refine((v) => Object.keys(v).length > 0 && (v.contact === undefined || Object.keys(v.contact).length > 0), "Give at least one field to change")
export type ProfilePatchT = z.infer<typeof ProfilePatch>

/** Legal identity: owners only (people), never verified by this call; assistants can only propose it. */
export const LEGAL_FIELDS = ["legal_name", "legal_entity_type", "cr_number", "cr_branch", "registered_address"] as const
/** Public, customer-facing identity: managers and owners; assistants propose it (live at once on the storefront). */
export const PUBLIC_FIELDS = ["trading_name", "contact", "opening_hours", "logo", "favicon", "social"] as const

/** Profile field keys a patch touches (contact sub-fields count as contact.<name>). */
export function touched(p: Partial<ProfilePatchT>) {
  const out: string[] = []
  for (const [k, v] of Object.entries(p)) {
    if (v === undefined) continue
    if (k === "contact") for (const [ck, cv] of Object.entries(v as any)) { if (cv !== undefined) out.push(`contact.${ck}`) }
    else out.push(k)
  }
  return out
}
export const touchesLegal = (p: Partial<ProfilePatchT>) => LEGAL_FIELDS.some((k) => (p as any)[k] !== undefined)
export const touchesPublic = (p: Partial<ProfilePatchT>) => PUBLIC_FIELDS.some((k) => (p as any)[k] !== undefined)

/* ---------------------------------------------------------------- storage */

const svc = (c: C) => c.resolve(BUSINESS_MODULE)

export async function profileRow(c: C, tenantId: string): Promise<any | null> {
  const [row] = await svc(c).listBusinessProfiles({ tenant_id: tenantId }, { take: 1 })
  return row ?? null
}

async function ensureRow(c: C, tenantId: string) {
  const row = await profileRow(c, tenantId)
  if (row) return row
  try {
    return await svc(c).createBusinessProfiles({ tenant_id: tenantId })
  } catch {
    // Created concurrently (unique tenant_id): use that row.
    const again = await profileRow(c, tenantId)
    if (!again) throw new FouladError("conflict", "The business profile could not be created; try again")
    return again
  }
}

const loc = (en: string | null | undefined, ar: string | null | undefined) => (en || ar ? { ...(en ? { en } : {}), ...(ar ? { ar } : {}) } : null)
const locCols = (prefix: string, v: { en?: string; ar?: string } | null) => ({ [`${prefix}_en`]: v?.en ?? null, [`${prefix}_ar`]: v?.ar ?? null })

/** Who changed the profile, for provenance and the audit row. */
export type ProfileAuthor = { actor: Actor; channel: string; approvalId?: string | null; approvedBy?: string | null }

/** The approving person of an approved assistant proposal, and whether they own the business. */
async function approverOf(c: C, tenantId: string, approvalId: string) {
  const [apr] = await c.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: approvalId, tenant_id: tenantId }, { take: 1 })
  if (!apr?.decided_by) return { id: null as string | null, owner: false }
  const [m] = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user", actor_id: apr.decided_by }, { take: 1 })
  return { id: apr.decided_by as string, owner: m?.role === "owner" }
}

/**
 * Who may change which fields. Throws when the caller may not.
 * - industry and legal identity: the owner (a person). Industry keeps its earlier rule (an owner-level credential).
 * - public fields: managers and owners (the pipeline's minRole).
 * - an assistant or integration changes public or legal fields only through an approved proposal (apiClientApproval);
 *   legal identity proposals must be approved by an owner.
 */
export async function assertMayChange(c: C, tenantId: string, a: ProfileAuthor, p: Partial<ProfilePatchT>) {
  const owner = hasRole(a.actor, tenantId, "owner")
  if (p.industry !== undefined && !owner) throw new FouladError("forbidden", "Only the business owner can change the industry", { reason: "owner_only" })
  if (p.numerals !== undefined && !owner) throw new FouladError("forbidden", "Only the business owner can change the digits setting", { reason: "owner_only" })
  const legal = touchesLegal(p)
  if (a.actor.type === "user") {
    if (legal && !owner) throw new FouladError("forbidden", "Only the business owner can change the legal identity", { reason: "owner_only" })
    return { approvedBy: null as string | null }
  }
  if (!legal && !touchesPublic(p)) return { approvedBy: null }
  if (!a.approvalId) throw new FouladError("forbidden", "An assistant can only propose changes to the business profile; a person approves them in the Sedra app", { reason: "approval_required" })
  const approver = await approverOf(c, tenantId, a.approvalId)
  if (legal && !approver.owner) throw new FouladError("forbidden", "A legal identity change proposed by an assistant must be approved by the business owner", { reason: "owner_approval_required" })
  return { approvedBy: approver.id }
}

/** Media library asset of this business (tenant-scoped), as { asset_id, url }. */
async function assetOf(c: C, tenantId: string, id: string) {
  const [a] = await c.resolve(WEBSITE_MODULE).listMediaAssets({ id, tenant_id: tenantId }, { take: 1 })
  if (!a) throw new FouladError("invalid_input", "Image not found in this business's media library", { reason: "asset_not_found", asset_id: id })
  return { asset_id: a.id as string, url: a.url as string }
}

/** Database columns for a patch (validated). Media asset ids are resolved to their URLs. */
export async function columnsFor(c: C, tenantId: string, p: Partial<ProfilePatchT>) {
  const cols: Record<string, unknown> = {}
  if (p.trading_name !== undefined) Object.assign(cols, locCols("trading_name", p.trading_name))
  if (p.legal_name !== undefined) Object.assign(cols, locCols("legal_name", p.legal_name))
  if (p.registered_address !== undefined) Object.assign(cols, locCols("registered_address", p.registered_address))
  if (p.opening_hours !== undefined) Object.assign(cols, locCols("opening_hours", p.opening_hours))
  for (const k of ["legal_entity_type", "cr_number", "cr_branch"] as const) if (p[k] !== undefined) cols[k] = p[k]
  if (p.contact) {
    if (p.contact.phone !== undefined) cols.contact_phone = p.contact.phone
    if (p.contact.whatsapp !== undefined) cols.contact_whatsapp = p.contact.whatsapp
    if (p.contact.email !== undefined) cols.contact_email = p.contact.email?.toLowerCase() ?? null
    if (p.contact.address !== undefined) Object.assign(cols, locCols("contact_address", p.contact.address))
  }
  for (const k of ["logo", "favicon"] as const) {
    if (p[k] === undefined) continue
    const a = p[k] ? await assetOf(c, tenantId, p[k]!.asset_id) : null
    cols[`${k}_asset_id`] = a?.asset_id ?? null
    cols[`${k}_url`] = a?.url ?? null
  }
  if (p.social !== undefined) cols.social = p.social && p.social.length ? { links: p.social } : null
  return cols
}

/**
 * Applies a validated patch: role rules, media checks, provenance per field, then one write. Industry stays on the
 * tenant record (as before). Returns the profile view. The caller (the capability pipeline) writes the audit row.
 */
export async function updateProfile(c: C, tenantId: string, a: ProfileAuthor, p: Partial<ProfilePatchT>) {
  const { approvedBy } = await assertMayChange(c, tenantId, a, p)
  const { industry, numerals, ...rest } = p
  const cols = await columnsFor(c, tenantId, rest)
  if (industry !== undefined) await c.resolve(TENANT_MODULE).updateTenants({ id: tenantId, industry })
  if (numerals !== undefined) {
    // The tenant module merges JSON settings, so a cleared value is written as null (read as the default), never omitted.
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
    const cur = (typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings) ?? {}
    await c.resolve(TENANT_MODULE).updateTenants({ id: tenantId, settings: { ...cur, numerals } })
  }
  const keys = touched(rest)
  if (keys.length) {
    const row = await ensureRow(c, tenantId)
    const at = new Date().toISOString()
    const by = { type: a.actor.type, id: a.actor.id }
    const entry = {
      status: "unverified", source: a.actor.type === "user" ? "merchant" : "assistant_proposal", updated_by: by, channel: a.channel, updated_at: at,
      ...(a.approvalId ? { approval_id: a.approvalId, approved_by: approvedBy } : {}),
    }
    // provenance is a JSON object: the module merges it, so each write replaces only the keys it touches.
    const provenance = Object.fromEntries(keys.map((k) => [k, entry]))
    // A changed phone or email is no longer the verified one (business-contact-otp.ts). Cleared BEFORE the contact is
    // written and never swallowed: if clearing fails the change fails visibly and nothing was changed; if the write
    // then fails, the contact is merely unverified (the safe direction).
    if (rest.contact && (rest.contact.phone !== undefined || rest.contact.email !== undefined)) {
      await require("./business-contact-otp").clearOnContactChange(c, tenantId, { phone: rest.contact.phone, email: rest.contact.email })
    }
    await svc(c).updateBusinessProfiles({ id: row.id, ...cols, provenance })
    if (rest.social !== undefined) {
      // JSON merge would keep removed links: write the social column as a whole document.
      await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update foulad_business_profile set social = ?::jsonb, updated_at = now() where id = ?`, [cols.social === null ? null : JSON.stringify(cols.social), row.id])
    }
  }
  // The ledger's merchant profile uses these fields: a waiting ledger is checked at once (best effort, never fails the save).
  if (keys.length) await require("./erp/hooks").afterMerchantDetailsChanged(c, tenantId, "profile_updated")
  return profileView(c, tenantId)
}

/* ---------------------------------------------------------------- verified identity (verification flow only) */

const CURRENT = new Set(["verified", "expiring_soon"])

/**
 * Records the legal identity a business verification has just verified (called by the verification flow on every
 * transition to "verified": automatic approval, reviewer approval, reinstatement, renewal). Later edits to the
 * verification's details are not verified until the next approval, so the profile keeps this snapshot.
 */
export async function recordVerifiedIdentity(c: C, v: any) {
  if (!v?.tenant_id || v.status !== "verified") return
  const row = await ensureRow(c, v.tenant_id)
  const verified_identity = {
    legal_name_en: v.legal_name_en ?? null, legal_name_ar: v.legal_name_ar ?? null, legal_entity_type: v.legal_entity_type ?? null,
    cr_number: v.registration_number ?? null, cr_branch: v.branch_number ?? null,
    verification_id: v.id, verified_at: new Date(v.last_verified_at ?? v.verified_at ?? Date.now()).toISOString(),
    source: "business_verification", registry_source: v.registry_source ?? null, country_code: v.country_code ?? null,
  }
  await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update foulad_business_profile set verified_identity = ?::jsonb, updated_at = now() where id = ?`, [JSON.stringify(verified_identity), row.id])
  await require("./erp/hooks").afterMerchantDetailsChanged(c, v.tenant_id, "profile_updated")
  return verified_identity
}

/* ---------------------------------------------------------------- views */

export type FieldView = { value: any; status: "verified" | "unverified" | "lapsed" | "missing"; source: string | null; updated_at?: string | null; verified_at?: string | null; unverified_value?: any }

const field = (value: any, status: FieldView["status"], source: string | null, extra: Partial<FieldView> = {}): FieldView =>
  value === null || value === undefined ? { value: null, status: "missing", source: null } : { value, status, source, ...extra }

async function verificationOf(c: C, tenantId: string) {
  const [v] = await c.resolve(ONBOARDING_MODULE).listBusinessVerifications({ tenant_id: tenantId }, { take: 1 })
  return v ?? null
}

async function websiteConfig(c: C, tenantId: string) {
  const [site] = await c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: tenantId }, { take: 1, select: ["id", "published"] })
  return site?.published ?? null
}

const same = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * The resolved profile. `site` is the website configuration whose own values are the fallback (the published one by
 * default; the storefront passes the configuration it is rendering, draft or published).
 */
export async function resolveProfile(c: C, tenantId: string, opts: { site?: any | null; tenant?: any; verification?: any | null } = {}) {
  const tenant = opts.tenant ?? (await c.resolve(TENANT_MODULE).retrieveTenant(tenantId))
  const row = (await profileRow(c, tenantId)) ?? {}
  const v = opts.verification !== undefined ? opts.verification : await verificationOf(c, tenantId)
  const site = opts.site !== undefined ? opts.site : await websiteConfig(c, tenantId)
  const prov = (row.provenance ?? {}) as Record<string, any>
  const p = (k: string) => ({ source: prov[k]?.source ?? "merchant", updated_at: prov[k]?.updated_at ?? null })
  const settings = (typeof tenant?.settings === "string" ? JSON.parse(tenant.settings) : tenant?.settings) ?? {}

  // Verified identity: the snapshot recorded by the verification flow; for businesses verified before it existed,
  // the current verification row (it is verified now).
  const current = !!v && CURRENT.has(v.status)
  const snap = row.verified_identity ?? (current ? { legal_name_en: v.legal_name_en, legal_name_ar: v.legal_name_ar, legal_entity_type: v.legal_entity_type, cr_number: v.registration_number, cr_branch: v.branch_number, verified_at: v.last_verified_at ?? v.verified_at, source: "business_verification" } : null)
  const legal = (key: string, verifiedValue: any, entered: any): FieldView => {
    const vAt = snap?.verified_at ? new Date(snap.verified_at).toISOString() : null
    if (current && snap && verifiedValue !== null && verifiedValue !== undefined) {
      return { value: verifiedValue, status: "verified", source: "business_verification", verified_at: vAt, ...(entered !== null && entered !== undefined && !same(entered, verifiedValue) ? { unverified_value: entered } : {}) }
    }
    if (entered !== null && entered !== undefined) return field(entered, "unverified", p(key).source, { updated_at: p(key).updated_at })
    if (snap && verifiedValue !== null && verifiedValue !== undefined) return { value: verifiedValue, status: "lapsed", source: "business_verification", verified_at: vAt }
    return field(null, "missing", null)
  }
  const fromProfile = (key: string, value: any, fallback: any, fallbackSource: string) =>
    value !== null && value !== undefined ? field(value, "unverified", p(key).source, { updated_at: p(key).updated_at }) : field(fallback ?? null, "unverified", fallbackSource)
  const sc = site?.contact ?? {}
  const links = (row.social as any)?.links

  return {
    tenant_id: tenantId,
    industry: tenant?.industry ?? null,
    numerals: settings.numerals === "arab" ? "arab" : "latin",
    trading_name: (() => {
      const own = loc(row.trading_name_en, row.trading_name_ar)
      if (own || !site?.branding?.store_name) return fromProfile("trading_name", own, loc(tenant?.name, settings.name_ar ?? null), "business_name")
      return fromProfile("trading_name", null, site.branding.store_name, "website")
    })(),
    legal_name: legal("legal_name", snap ? loc(snap.legal_name_en, snap.legal_name_ar) : null, loc(row.legal_name_en, row.legal_name_ar)),
    legal_entity_type: legal("legal_entity_type", snap?.legal_entity_type ?? null, row.legal_entity_type ?? null),
    cr_number: legal("cr_number", snap?.cr_number ?? null, row.cr_number ?? null),
    cr_branch: legal("cr_branch", snap?.cr_branch ?? null, row.cr_branch ?? null),
    // Not part of business verification today: always business-entered.
    registered_address: fromProfile("registered_address", loc(row.registered_address_en, row.registered_address_ar), null, "merchant"),
    contact: {
      phone: fromProfile("contact.phone", row.contact_phone ?? null, sc.phone, "website"),
      whatsapp: fromProfile("contact.whatsapp", row.contact_whatsapp ?? null, sc.whatsapp, "website"),
      email: fromProfile("contact.email", row.contact_email ?? null, sc.email, "website"),
      address: fromProfile("contact.address", loc(row.contact_address_en, row.contact_address_ar), sc.address, "website"),
    },
    opening_hours: fromProfile("opening_hours", loc(row.opening_hours_en, row.opening_hours_ar), sc.opening_hours, "website"),
    logo: fromProfile("logo", row.logo_url ? { asset_id: row.logo_asset_id ?? null, url: row.logo_url } : null, site?.branding?.logo_url ? { asset_id: null, url: site.branding.logo_url } : null, "website"),
    favicon: fromProfile("favicon", row.favicon_url ? { asset_id: row.favicon_asset_id ?? null, url: row.favicon_url } : null, site?.branding?.favicon_url ? { asset_id: null, url: site.branding.favicon_url } : null, "website"),
    social: fromProfile("social", links?.length ? links : null, site?.social?.length ? site.social : null, "website"),
    verification: { status: v?.status ?? "not_started", verified: current, verified_at: snap?.verified_at ?? null },
    updated_at: row.updated_at ?? null,
  }
}

/** The profile for the Sedra app and AI (business.profile.get), with what is still missing (never blocking). */
export async function profileView(c: C, tenantId: string) {
  const r = await resolveProfile(c, tenantId)
  const missing = (["trading_name", "legal_name", "cr_number", "registered_address"] as const).filter((k) => r[k].status === "missing")
  if (r.contact.phone.status === "missing" && r.contact.whatsapp.status === "missing" && r.contact.email.status === "missing") missing.push("contact" as any)
  // Additive: verified state of the phone and email (business-contact-otp.ts). Not business verification; never gates anything.
  const contact_verification = await require("./business-contact-otp").contactVerificationView(c, tenantId)
  return { ...r, contact_verification, completeness: { missing, blocks_selling: false } }
}

/** Public subset (storefront, legal pages, receipts): plain values, no provenance, nothing private. */
export type PublicProfile = ReturnType<typeof toPublic>
export function toPublic(r: Awaited<ReturnType<typeof resolveProfile>>) {
  const v = (f: FieldView) => f.value
  return {
    trading_name: v(r.trading_name),
    legal_name: v(r.legal_name), legal_entity_type: v(r.legal_entity_type), cr_number: v(r.cr_number), cr_branch: v(r.cr_branch),
    registered_address: v(r.registered_address),
    legal_identity_verified: r.legal_name.status === "verified" || r.cr_number.status === "verified",
    contact: {
      ...(r.contact.phone.value ? { phone: r.contact.phone.value } : {}), ...(r.contact.whatsapp.value ? { whatsapp: r.contact.whatsapp.value } : {}),
      ...(r.contact.email.value ? { email: r.contact.email.value } : {}), ...(r.contact.address.value ? { address: r.contact.address.value } : {}),
      ...(r.opening_hours.value ? { opening_hours: r.opening_hours.value } : {}),
    },
    logo_url: r.logo.value?.url ?? null, favicon_url: r.favicon.value?.url ?? null,
    social: r.social.value ?? [],
  }
}

export async function publicProfile(c: C, tenantId: string, site: any | null) {
  return toPublic(await resolveProfile(c, tenantId, { site }))
}

/* ---------------------------------------------------------------- storefront and legal pages */

/** Tokens a website text may use; resolved when the site is rendered (preview and live), never stored. */
export const PROFILE_TOKENS = ["trading_name", "legal_name", "legal_entity_type", "cr_number", "cr_branch", "registered_address", "contact_email", "contact_phone", "contact_whatsapp", "contact_address", "opening_hours"] as const
const TOKEN = /\{\{\s*([a-z_]+)\s*\}\}/g
const URL_KEYS = new Set(["href", "url", "image_url", "logo_url", "favicon_url"])

function tokenValues(pub: PublicProfile, lang: "en" | "ar"): Record<string, string> {
  const t = (x: any) => (x && typeof x === "object" ? (lang === "ar" ? x.ar || x.en : x.en || x.ar) ?? "" : x ?? "")
  return {
    trading_name: t(pub.trading_name), legal_name: t(pub.legal_name), legal_entity_type: t(pub.legal_entity_type),
    cr_number: t(pub.cr_number), cr_branch: t(pub.cr_branch), registered_address: t(pub.registered_address),
    contact_email: t(pub.contact.email), contact_phone: t(pub.contact.phone), contact_whatsapp: t(pub.contact.whatsapp),
    contact_address: t(pub.contact.address), opening_hours: t(pub.contact.opening_hours),
  }
}

/**
 * Replaces {{tokens}} in localized texts (en/ar strings) with profile values. Unknown tokens and tokens whose value is
 * still empty stay visible (the business sees what to complete in the preview); URLs are never touched.
 */
export function resolveTokens<T>(node: T, pub: PublicProfile): T {
  const vals = { en: tokenValues(pub, "en"), ar: tokenValues(pub, "ar") }
  const walk = (x: any, key?: string): any => {
    if (Array.isArray(x)) return x.map((y) => walk(y))
    if (!x || typeof x !== "object") return x
    const out: any = {}
    for (const [k, v] of Object.entries(x)) {
      if (URL_KEYS.has(k)) out[k] = v
      else if ((k === "en" || k === "ar") && typeof v === "string" && v.includes("{{")) out[k] = v.replace(TOKEN, (m, name) => vals[k][name] || m)
      else out[k] = walk(v, k)
    }
    return out
  }
  return walk(node)
}

/**
 * The website configuration as rendered: profile values fill (and take precedence over) the website's contact,
 * opening hours, logo, favicon and social links, and profile tokens in texts are resolved. Never written back.
 */
export function applyProfile(cfg: any, pub: PublicProfile) {
  if (!cfg) return cfg
  const out = resolveTokens(cfg, pub)
  out.contact = { ...(cfg.contact ?? {}), ...pub.contact }
  // The trading name falls back to the website's own store name, so applying it never changes a site without a profile name.
  out.branding = { ...(out.branding ?? {}), ...(pub.trading_name ? { store_name: pub.trading_name } : {}), ...(pub.logo_url ? { logo_url: pub.logo_url } : {}), ...(pub.favicon_url ? { favicon_url: pub.favicon_url } : {}) }
  if (pub.social.length) out.social = pub.social
  return out
}
