import { inboxVisibilityFilter } from "./notification-scope"
import { endActAsGrantsForSessions, endActAsGrantsForUser } from "./act-as-end"
import { disablePushForSessions, disablePushForUser } from "./push-devices"
import { seesTestBusinesses, testTenantIds } from "./qa-visibility"
import crypto from "crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { updateUsersWorkflow } from "@medusajs/medusa/core-flows"
import { APP_ACCESS_MODULE } from "../../modules/app-access"
import { TENANT_MODULE } from "../../modules/tenant"
import { ONBOARDING_MODULE } from "../../modules/onboarding"
import { HELPDESK_MODULE } from "../../modules/helpdesk"
import { WEBSITE_MODULE } from "../../modules/website"
import { isAccountDeleted, markedAmong } from "./account-deleted"
import { withTenantOwnerLock } from "./tenant-owner-lock"
import { stableError } from "./safe-error"
import { FouladError } from "./errors"
import { identityProvider } from "./identity"
import { ingestImage } from "./media-library"
import { audit, auditInTransaction } from "./admin-audit"
import type { Actor } from "./authz"
import { isProductionRuntime } from "./runtime-env"
import { emailProven, restrictedTestCredential } from "./app-auth"
import { isTestEmail } from "./test-accounts"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FORMER_MEMBER_LABEL, hasLinkedShopperAccount, linkedShopperId, noticeIntegrationsStayActive, noticeStaffReassign, previewBody, shopperDeleteAvailable, stayingActiveByBusiness } from "./account-deletion-policy"

/**
 * My Profile for every Sedra user (any role). The Medusa user stays the single identity record:
 * first/last name and avatar_url are Medusa fields; display name, contact phone and preferences live in
 * user.metadata.sedra_profile. Sign-in methods are foulad_app_identity rows; sessions are foulad_app_session rows.
 * Sensitive changes (link, unlink, revoke all, delete account) need recent authentication: a session signed in
 * within RECENT_AUTH_MIN minutes, or a fresh proof from a sign-in method already linked to the account (reauth).
 */
type C = any
const RECENT_AUTH_MIN = 10
export const NOTIFICATION_CATEGORIES = [
  { id: "approvals", name: { en: "Approvals", ar: "الموافقات" }, types: ["approval"] },
  { id: "orders", name: { en: "Orders", ar: "الطلبات" }, types: ["order"] },
  { id: "bookings", name: { en: "Bookings", ar: "الحجوزات" }, types: ["booking"] },
  { id: "payments", name: { en: "Payments and billing", ar: "المدفوعات والفواتير" }, types: ["payment_recorded", "billing"] },
  { id: "applications", name: { en: "Seller applications", ar: "طلبات البائعين" }, types: ["application"] },
  { id: "devices", name: { en: "Devices", ar: "الأجهزة" }, types: ["device"] },
  { id: "workforce", name: { en: "Specialist updates", ar: "تحديثات المختصين" }, types: ["workforce"] },
  { id: "platform", name: { en: "Sedra announcements", ar: "إعلانات سيدرا" }, types: ["general"] },
] as const
const CATEGORY_OF_TYPE = new Map<string, string>(NOTIFICATION_CATEGORIES.flatMap((c) => c.types.map((t) => [t, c.id] as [string, string])))

const meta = (u: any) => (u?.metadata?.sedra_profile ?? {}) as { display_name?: string | null; phone?: string | null; preferences?: any; locale?: string | null }
const publicEmail = (e?: string | null) => (e && !e.endsWith("@users.sedra.invalid") ? e : null)

export async function getProfile(c: C, userId: string) {
  const u = await c.resolve(Modules.USER).retrieveUser(userId)
  const m = meta(u)
  const ids = await c.resolve(APP_ACCESS_MODULE).listAppIdentities({ user_id: userId }, { take: 50 })
  const notif = m.preferences?.notifications ?? {}
  return {
    user_id: u.id,
    email: publicEmail(u.email),
    email_source: ids.find((i: any) => i.email === u.email)?.provider ?? null,
    first_name: u.first_name ?? null, last_name: u.last_name ?? null,
    full_name: [u.first_name, u.last_name].filter(Boolean).join(" ") || null,
    display_name: m.display_name ?? null,
    phone: m.phone ?? null, phone_verified: false,
    avatar_url: u.avatar_url ?? null,
    locale: m.locale ?? null,
    preferences: { notifications: Object.fromEntries(NOTIFICATION_CATEGORIES.map((cat) => [cat.id, notif[cat.id] !== false])) },
    notification_categories: NOTIFICATION_CATEGORIES.map(({ id, name }) => ({ id, name })),
    sign_in_methods: ids.length,
    created_at: u.created_at,
  }
}

export async function updateProfile(c: C, actor: Actor, p: { full_name?: string | null; first_name?: string | null; last_name?: string | null; display_name?: string | null; phone?: string | null; locale?: string | null; preferences?: { notifications?: Record<string, boolean> } }) {
  const u = await c.resolve(Modules.USER).retrieveUser(actor.id)
  const m = meta(u)
  let first = p.first_name !== undefined ? p.first_name : u.first_name
  let last = p.last_name !== undefined ? p.last_name : u.last_name
  if (p.full_name !== undefined) {
    const parts = (p.full_name ?? "").trim().split(/\s+/).filter(Boolean)
    first = parts[0] ?? null
    last = parts.slice(1).join(" ") || null
  }
  const unknown = Object.keys(p.preferences?.notifications ?? {}).filter((k) => !NOTIFICATION_CATEGORIES.some((cat) => cat.id === k))
  if (unknown.length) throw new FouladError("invalid_input", `Unknown notification categories: ${unknown.join(", ")}`, { unknown })
  const next = {
    ...m,
    ...(p.display_name !== undefined ? { display_name: p.display_name?.trim() || null } : {}),
    ...(p.phone !== undefined ? { phone: p.phone?.trim() || null } : {}),
    ...(p.locale !== undefined ? { locale: p.locale } : {}),
    preferences: { ...(m.preferences ?? {}), notifications: { ...(m.preferences?.notifications ?? {}), ...(p.preferences?.notifications ?? {}) } },
  }
  await updateUsersWorkflow(c).run({ input: { updates: [{ id: u.id, first_name: first ?? null, last_name: last ?? null, metadata: { ...(u.metadata ?? {}), sedra_profile: next } }] } as any })
  await audit(c, actor, null, "me.profile.update", "write", { fields: Object.keys(p) }, { user_id: u.id })
  return getProfile(c, u.id)
}

/** Push delivery honours the person's notification preferences (the inbox entry is always written). */
export async function wantsPush(c: C, userId: string, type: string) {
  const cat = CATEGORY_OF_TYPE.get(type) ?? "platform"
  try {
    const u = await c.resolve(Modules.USER).retrieveUser(userId, { select: ["id", "metadata"] })
    return meta(u).preferences?.notifications?.[cat] !== false
  } catch { return true }
}

/* ---------------------------------------------------------------- avatar */

const MAX_AVATAR = 2 * 1024 * 1024
function sniff(b: Buffer): "png" | "jpg" | "webp" | null {
  if (b.length > 12 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png"
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg"
  if (b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "webp"
  return null
}
const MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" } as const
const ingestConfigured = () => !!(process.env.MEDIA_INGEST_URL && (process.env.MEDIA_INGEST_TOKEN ?? "").length >= 32)
const mediaBase = () => (process.env.MEDIA_PUBLIC_URL || "https://media.sedra.one").replace(/\/$/, "")

export async function storeObject(c: C, key: string, body: Buffer, type: string) {
  if (ingestConfigured()) {
    const r = await fetch(`${process.env.MEDIA_INGEST_URL!.replace(/\/$/, "")}/${key}`, { method: "PUT", headers: { authorization: `Bearer ${process.env.MEDIA_INGEST_TOKEN}`, "content-type": type }, body: new Uint8Array(body), signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new FouladError("conflict", "The photo could not be stored. Try again.", { reason: "media_store_failed", status: r.status })
    return `${mediaBase()}/${key}`
  }
  if (isProductionRuntime() && process.env.SEDRA_LOCAL_MEDIA !== "1") throw new FouladError("conflict", "Profile photos are not available yet", { reason: "media_not_configured" })
  // Development and CI: Medusa's configured file provider (local disk).
  const [f] = await c.resolve(Modules.FILE).createFiles([{ filename: key.split("/").pop(), mimeType: type, content: body.toString("base64"), access: "public" }])
  return f.url as string
}
/** Like dropObject but a failed delete throws (retryable); a missing object (404) is fine. Used by account deletion, where the image must really go. */
async function dropObjectStrict(url: string | null | undefined) {
  if (!url || !ingestConfigured() || !url.startsWith(`${mediaBase()}/media/avatars/`)) return
  const key = url.slice(mediaBase().length + 1)
  const r = await fetch(`${process.env.MEDIA_INGEST_URL!.replace(/\/$/, "")}/${key}`, { method: "DELETE", headers: { authorization: `Bearer ${process.env.MEDIA_INGEST_TOKEN}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null)
  if (!r || (!r.ok && r.status !== 404)) throw new FouladError("conflict", "Your profile photo could not be removed yet. Try again in a moment", { reason: "avatar_delete_failed", retryable: true })
}

async function dropObject(url: string | null | undefined) {
  if (!url || !ingestConfigured() || !url.startsWith(`${mediaBase()}/media/avatars/`)) return
  const key = url.slice(mediaBase().length + 1)
  await fetch(`${process.env.MEDIA_INGEST_URL!.replace(/\/$/, "")}/${key}`, { method: "DELETE", headers: { authorization: `Bearer ${process.env.MEDIA_INGEST_TOKEN}` }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
}

/**
 * Merchant images (logos, banners, product photos): PNG, JPEG or WebP checked by content, at most 5 MB,
 * stored at media.sedra.one/media/<business>/uploads/<sha256>.<ext> (content-addressed, so re-uploads dedupe).
 */
export async function storeMerchantImage(c: C, actor: Actor, tenant: { id: string; handle: string }, dataBase64: string, declaredType?: string, purpose?: string) {
  const body = Buffer.from(dataBase64.replace(/^data:[^,]*,/, ""), "base64")
  if (!body.length) throw new FouladError("invalid_input", "Empty image")
  const max = 5 * 1024 * 1024
  if (body.length > max) throw new FouladError("invalid_input", "The image is larger than 5 MB", { reason: "too_large", max_bytes: max })
  const ext = sniff(body)
  if (!ext) throw new FouladError("invalid_input", "Use a PNG, JPEG or WebP image (convert HEIC to JPEG first)", { reason: "unsupported_type", allowed: Object.values(MIME) })
  if (declaredType && declaredType !== MIME[ext]) throw new FouladError("invalid_input", "The image content does not match its type", { reason: "type_mismatch" })
  // Media library: optimised (WebP sizes), deduplicated, counted against the storage allowance.
  const r = await ingestImage(c, actor, tenant.id, body, { source: "upload", tags: purpose ? [purpose] : [] })
  await audit(c, actor, tenant.id, "media.upload", "write", { bytes: body.length, type: MIME[ext], purpose: purpose ?? null }, { url: r.asset.url, asset_id: r.asset.id })
  return { url: r.asset.url, bytes: r.asset.bytes, content_type: r.asset.content_type, asset: r.asset, deduplicated: r.deduplicated }
}

/** Only the signed-in user can change their own photo (the user id comes from the session, never the request). */
export async function setAvatar(c: C, actor: Actor, dataBase64: string, declaredType?: string) {
  const body = Buffer.from(dataBase64.replace(/^data:[^,]*,/, ""), "base64")
  if (!body.length) throw new FouladError("invalid_input", "Empty image")
  if (body.length > MAX_AVATAR) throw new FouladError("invalid_input", "The photo is larger than 2 MB", { reason: "too_large", max_bytes: MAX_AVATAR })
  const ext = sniff(body)
  if (!ext) throw new FouladError("invalid_input", "Use a PNG, JPEG or WebP image", { reason: "unsupported_type", allowed: Object.values(MIME) })
  if (declaredType && declaredType !== MIME[ext]) throw new FouladError("invalid_input", "The image content does not match its type", { reason: "type_mismatch" })
  const hash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 32)
  const url = await storeObject(c, `media/avatars/${actor.id.toLowerCase()}/${hash}.${ext}`, body, MIME[ext])
  const u = await c.resolve(Modules.USER).retrieveUser(actor.id)
  await updateUsersWorkflow(c).run({ input: { updates: [{ id: actor.id, avatar_url: url }] } as any })
  if (u.avatar_url && u.avatar_url !== url) await dropObject(u.avatar_url)
  await audit(c, actor, null, "me.avatar.set", "write", { bytes: body.length, type: MIME[ext] }, { avatar_url: url })
  return { avatar_url: url, bytes: body.length, content_type: MIME[ext] }
}

export async function removeAvatar(c: C, actor: Actor) {
  const u = await c.resolve(Modules.USER).retrieveUser(actor.id)
  await updateUsersWorkflow(c).run({ input: { updates: [{ id: actor.id, avatar_url: null }] } as any })
  await dropObject(u.avatar_url)
  await audit(c, actor, null, "me.avatar.remove", "write", {}, { removed: !!u.avatar_url })
  return { avatar_url: null, removed: !!u.avatar_url }
}

/* ---------------------------------------------------------------- recent authentication */

export type Reauth = { provider: string; [k: string]: unknown }
/** Passes when this session signed in recently, or `reauth` proves control of a sign-in method of this account. */
export async function requireRecentAuth(c: C, actor: Actor, sessionId: string, reauth?: Reauth) {
  const access = c.resolve(APP_ACCESS_MODULE)
  const [s] = await access.listAppSessions({ id: sessionId }, { take: 1 })
  if (s && Date.now() - new Date(s.created_at).getTime() < RECENT_AUTH_MIN * 60_000) return "recent_session"
  if (reauth) {
    const p = identityProvider(reauth.provider)
    if (!p) throw new FouladError("invalid_input", "Unknown sign-in method", { reason: "unknown_provider" })
    const id = await p.verify(reauth)
    const [mine] = await access.listAppIdentities({ provider: id.provider, subject: id.subject, user_id: actor.id }, { take: 1 })
    if (mine) return "reauthenticated"
    throw new FouladError("forbidden", "That sign-in does not belong to this account", { reason: "reauth_mismatch" })
  }
  throw new FouladError("forbidden", "Please confirm it's you: sign in again or send reauth", { reason: "recent_auth_required", max_age_minutes: RECENT_AUTH_MIN })
}

/* ---------------------------------------------------------------- identities */

const identityView = (i: any) => ({
  id: i.id, provider: i.provider, email: i.email ?? null, email_verified: i.email_verified, is_private_relay: i.is_private_relay,
  display_name: i.display_name ?? null, linked_at: i.created_at, last_login_at: i.last_login_at ?? null,
})

export async function listIdentities(c: C, userId: string) {
  const rows = await c.resolve(APP_ACCESS_MODULE).listAppIdentities({ user_id: userId }, { take: 50, order: { created_at: "ASC" } })
  return rows.map(identityView)
}

/**
 * Links a new sign-in method to the signed-in account. The new identity is proven with a fresh provider token;
 * the account is proven by the session (recent) or reauth. Never creates a user and never merges accounts:
 * an identity that already belongs to another Sedra user is refused (409 identity_in_use).
 */
export async function linkIdentity(c: C, actor: Actor, sessionId: string, providerId: string, input: Record<string, unknown>, reauth?: Reauth) {
  const p = identityProvider(providerId)
  if (!p || (!p.public && providerId !== "dev")) throw new FouladError("not_found", `Sign-in with ${providerId} is not available`)
  await requireRecentAuth(c, actor, sessionId, reauth)
  const id = await p.verify(input)
  // A restricted developer identity (QA secret, or any developer sign-in on production) may only be linked to an
  // account whose own email is a reserved test address, so it can never become a way into a real account.
  if (id.provider === "dev" && restrictedTestCredential(id.credential ?? "dev")) {
    const [me] = await c.resolve(Modules.USER).listUsers({ id: actor.id }, { take: 1 })
    if (!me || !isTestEmail(me.email)) throw new FouladError("forbidden", "Developer sign-in is limited to test accounts", { reason: "test_accounts_only" })
  }
  const access = c.resolve(APP_ACCESS_MODULE)
  const [existing] = await access.listAppIdentities({ provider: id.provider, subject: id.subject }, { take: 1 })
  if (existing && existing.user_id !== actor.id) {
    await audit(c, actor, null, "me.identities.link_refused", "sensitive", { provider: id.provider }, { reason: "identity_in_use" })
    throw new FouladError("conflict", "This sign-in is already used by another Sedra account", { reason: "identity_in_use" })
  }
  // email_verified records whether the email is PROVEN to Sedra (verified and authoritative), as at sign-in.
  const row = existing ?? (await access.createAppIdentities({ provider: id.provider, subject: id.subject, email: id.email, email_verified: emailProven(id), is_private_relay: id.privateRelay, user_id: actor.id, display_name: id.name ?? null }))
  if (!existing) await audit(c, actor, null, "me.identities.link", "sensitive", { provider: id.provider }, { identity_id: row.id, private_relay: id.privateRelay })
  return { identity: identityView(row), already_linked: !!existing }
}

/** Unlinks a sign-in method (by identity id or provider). Refuses to remove the last one. */
export async function unlinkIdentity(c: C, actor: Actor, sessionId: string, ref: string, reauth?: Reauth) {
  const access = c.resolve(APP_ACCESS_MODULE)
  const mine = await access.listAppIdentities({ user_id: actor.id }, { take: 50 })
  const target = mine.filter((i: any) => i.id === ref || i.provider === ref)
  if (!target.length) throw new FouladError("not_found", "This sign-in method is not linked")
  if (target.length > 1) throw new FouladError("conflict", "Several sign-ins of this provider are linked; unlink by identity id", { reason: "ambiguous", identity_ids: target.map((t: any) => t.id) })
  if (mine.length - 1 < 1) throw new FouladError("conflict", "You cannot remove your only sign-in method", { reason: "last_sign_in_method" })
  await requireRecentAuth(c, actor, sessionId, reauth)
  await access.deleteAppIdentities([target[0].id])
  await audit(c, actor, null, "me.identities.unlink", "sensitive", { provider: target[0].provider }, { identity_id: target[0].id })
  return { unlinked: identityView(target[0]), remaining: mine.length - 1 }
}

/* ---------------------------------------------------------------- sessions */

const isReal = (s: any) => !String(s.provider).startsWith("rotated:")
const sessionView = (s: any, current: string) => ({
  id: s.id, device_name: s.device_name ?? null, sign_in_method: s.provider, platform: /iphone|ipad|ios/i.test(s.device_name ?? "") ? "ios" : null,
  created_at: s.created_at, last_used_at: s.last_used_at ?? null, expires_at: s.expires_at, is_current: s.id === current,
  status: s.revoked_at ? "revoked" : new Date(s.expires_at).getTime() < Date.now() ? "expired" : "active",
})

export async function listSessions(c: C, userId: string, current: string, includeEnded = false) {
  const rows = await c.resolve(APP_ACCESS_MODULE).listAppSessions({ user_id: userId }, { take: 200, order: { last_used_at: "DESC" } })
  return rows.filter(isReal).map((s: any) => sessionView(s, current)).filter((s: any) => includeEnded || s.status === "active")
}

export async function getSession(c: C, userId: string, current: string, id: string) {
  const [s] = await c.resolve(APP_ACCESS_MODULE).listAppSessions({ id, user_id: userId }, { take: 1 })
  if (!s || !isReal(s)) throw new FouladError("not_found", "Session not found")
  return sessionView(s, current)
}

/** Revoking a session also blocks its refresh token (refresh checks revoked_at). */
export async function revokeOwnSession(c: C, actor: Actor, current: string, id: string) {
  const s = await getSession(c, actor.id, current, id)
  if (s.status === "active") { await c.resolve(APP_ACCESS_MODULE).updateAppSessions({ id, revoked_at: new Date() }); await disablePushForSessions(c, [id]); if (id === current) await endActAsGrantsForUser(c, actor.id, actor.id, "signed_out"); else await endActAsGrantsForSessions(c, [id], actor.id) }
  await audit(c, actor, null, "me.sessions.revoke", "write", { session_id: id }, { was_current: s.is_current })
  return { session_id: id, revoked: true, was_current: s.is_current }
}

/** Sign out everywhere. keep_current (default true) keeps the calling session signed in. */
export async function revokeAllSessions(c: C, actor: Actor, current: string, keepCurrent = true) {
  const access = c.resolve(APP_ACCESS_MODULE)
  const active = (await access.listAppSessions({ user_id: actor.id, revoked_at: null }, { take: 500 })).filter(isReal).filter((s: any) => !keepCurrent || s.id !== current)
  if (active.length) await access.updateAppSessions(active.map((s: any) => ({ id: s.id, revoked_at: new Date() })))
  // Every token of the person except the kept session's: includes tokens registered before they were bound to a session.
  await disablePushForUser(c, actor.id, keepCurrent ? [current] : [])
  if (!keepCurrent) await endActAsGrantsForUser(c, actor.id, actor.id, "signed_out")
  else await endActAsGrantsForSessions(c, active.map((s: any) => s.id), actor.id)
  await audit(c, actor, null, "me.sessions.revoke_all", "sensitive", { keep_current: keepCurrent }, { revoked: active.length })
  return { revoked: active.length, kept_current: keepCurrent }
}

/* ---------------------------------------------------------------- data requests and deletion */

async function exportableNotifications(c: C, actor: Actor) {
  const hide = (await seesTestBusinesses(c, actor)) ? [] : await testTenantIds(c)
  const guard: any[] = [inboxVisibilityFilter(actor), ...(hide.length ? [{ $or: [{ tenant_id: null }, { tenant_id: { $nin: hide } }] }] : [])]
  return c.resolve(APP_ACCESS_MODULE).listAppNotifications({ user_id: actor.id, $and: guard }, { take: 500, order: { created_at: "DESC" } })
}

export async function exportMyData(c: C, actor: Actor) {
  const access = c.resolve(APP_ACCESS_MODULE)
  const [profile, identities, sessions, memberships, notifications] = await Promise.all([
    getProfile(c, actor.id), listIdentities(c, actor.id), listSessions(c, actor.id, "", true),
    c.resolve(TENANT_MODULE).listTenantMembers({ actor_type: "user", actor_id: actor.id }, { take: 500 }),
    // Same visibility as the inbox (P0 2026-12-05): businesses the person belongs to now, their account items, never
    // rows of another business (old fan-out or a revoked membership) and never hidden test-business rows.
    exportableNotifications(c, actor),
  ])
  await audit(c, actor, null, "me.data_export", "sensitive", {}, { identities: identities.length })
  return {
    generated_at: new Date().toISOString(), format_version: 1, profile, identities, sessions,
    memberships: memberships.map((m: any) => ({ tenant_id: m.tenant_id, role: m.role, vendor_id: m.vendor_id, since: m.created_at })),
    notifications: notifications.map((n: any) => ({ type: n.type, title: n.title, body: n.body, created_at: n.created_at, read_at: n.read_at })),
    note: "Business records you created for a business (orders, products, bookings) belong to that business and are not included.",
  }
}

/** Owner seats of `mine` that are the only seat of their kind: business owners (vendor_id null) and, per vendor, that vendor's owners. */
export async function soleOwnerSeats(c: C, tenants: any, userId: string, mine: any[]) {
  const tenantIds: string[] = []
  const vendorIds: string[] = []
  // Which KIND of seat is the only one (additive, for the refusal message): business seats (vendor_id null) and vendor seats are told apart here,
  // because a vendor seat also pushes its marketplace's tenant id into tenantIds (unchanged contract).
  const businessSeatIds: string[] = []
  const vendorSeatIds: string[] = []
  for (const m of mine.filter((x: any) => x.role === "owner")) {
    const owners = await tenants.listTenantMembers({ tenant_id: m.tenant_id, actor_type: "user", role: "owner" }, { take: 500 })
    // A vendor seat is an owner row with vendor_id set: it counts only for its own vendor, never for the business.
    // An owner whose own deletion has started (marker) is leaving and does not count.
    const gone = await markedAmong(c, owners.map((o: any) => o.actor_id))
    const others = owners.filter((o: any) => o.actor_id !== userId && !gone.has(o.actor_id) && (o.vendor_id ?? null) === (m.vendor_id ?? null))
    if (others.length) continue
    if (!tenantIds.includes(m.tenant_id)) tenantIds.push(m.tenant_id)
    if (m.vendor_id) {
      if (!vendorIds.includes(m.vendor_id)) vendorIds.push(m.vendor_id)
      if (!vendorSeatIds.includes(m.vendor_id)) vendorSeatIds.push(m.vendor_id)
    } else if (!businessSeatIds.includes(m.tenant_id)) businessSeatIds.push(m.tenant_id)
  }
  return { tenantIds, vendorIds, businessSeatIds, vendorSeatIds }
}
type SoleOwner = { tenantIds: string[]; vendorIds: string[]; businessSeatIds?: string[]; vendorSeatIds?: string[] }
/** Refusal wording per kind (en and ar), stable `details.kind`: business, vendor or business_and_vendor. */
export const SOLE_OWNER_MESSAGES = {
  business: { en: "You are the only owner of a business. Add another owner or close or transfer the business first.", ar: "أنت المالك الوحيد لنشاط تجاري. أضف مالكا آخر أو أغلق النشاط أو انقل ملكيته أولا." },
  vendor: { en: "You are the only owner of a seller shop on a marketplace. Add another owner of the shop or close or transfer the shop first.", ar: "أنت المالك الوحيد لمتجر بائع في سوق إلكتروني. أضف مالكا آخر للمتجر أو أغلق المتجر أو انقل ملكيته أولا." },
  business_and_vendor: { en: "You are the only owner of a business and of a seller shop on a marketplace. Add another owner to each, or close or transfer them first.", ar: "أنت المالك الوحيد لنشاط تجاري ولمتجر بائع في سوق إلكتروني. أضف مالكا آخر لكل منهما أو أغلقهما أو انقل ملكيتهما أولا." },
} as const
export const soleOwnerError = (s: SoleOwner) => {
  const business = s.businessSeatIds ?? (s.vendorIds.length ? [] : s.tenantIds)
  const vendor = s.vendorSeatIds ?? s.vendorIds
  const kind = business.length && vendor.length ? "business_and_vendor" : vendor.length ? "vendor" : "business"
  const reasons = [...business.map((id) => ({ kind: "business", id })), ...vendor.map((id) => ({ kind: "vendor", id }))]
  return new FouladError("conflict", SOLE_OWNER_MESSAGES[kind].en, { reason: "sole_owner", tenant_ids: s.tenantIds, ...(s.vendorIds.length ? { vendor_ids: s.vendorIds } : {}), kind, reasons, message_ar: SOLE_OWNER_MESSAGES[kind].ar }, SOLE_OWNER_MESSAGES[kind])
}

/** All rows matching `filter`, read page by page in a stable id order BEFORE the caller deletes or changes any of them (so the offsets cannot shift). */
async function allRows(list: (f: any, o: any) => Promise<any[]>, filter: any) {
  const out: any[] = []
  for (let skip = 0; ; skip += 500) {
    const page = await list(filter, { take: 500, skip, order: { id: "ASC" } })
    out.push(...page)
    if (page.length < 500) return out
  }
}

/** User metadata kept after deletion: the deletion marker and the QA flag (a non-personal marker that keeps test activity attributed). Everything else is personal or a link and is removed. */
const KEEP_USER_METADATA = new Set(["sedra_deleted_at", "sedra_deleted_qa", "sedra_qa_identity", "sedra_deletion_job", "sedra_deleted_shopper", "sedra_deleted_shopper_outcome", "sedra_deleted_customer_id", "sedra_deleted_vendors"])

/**
 * Deletes the signed-in Sedra account: memberships removed, every session revoked, sign-in methods removed,
 * personal fields erased (the user id stays so audit history remains consistent). Refused for platform
 * administrators, for a business's only owner and for a marketplace vendor's only owner (transfer ownership first).
 * The owner check and the removal of the memberships run under one per-business lock, so two owners deleting at the
 * same time cannot both pass. Irreversible; audited. Retention: docs/account-deletion.md.
 */
export async function deleteMyAccount(c: C, actor: Actor, sessionId: string, confirm: string, reauth?: Reauth, opts: { deleteShopperAccount?: boolean } = {}) {
  // Before the marker too: an unexpected error is a stable retryable conflict (class only), never logged with its message.
  return deleteMyAccountInner(c, actor, sessionId, confirm, reauth, opts).catch((e: any) => { throw stableError(e, "account_deletion_interrupted", "Deleting your account was interrupted. Try again in a moment") })
}

/** 409 shopper_account_step_up_required (not retryable): refused BEFORE the marker, nothing was changed. */
function shopperStepUpRequired() {
  return new FouladError("conflict", "Your shopper account can only be deleted here after a recent strong sign-in to it. Nothing was changed", {
    reason: "shopper_account_step_up_required", retryable: false, nothing_changed: true,
    how_to_proceed: ["delete_shopper_account_yourself: sign in to your shopper account and call POST /sedra/customer/account/delete", "relink_then_retry: link your shopper account again (POST /sedra/app/me/customer-account) with a strong, recent shopper sign-in, then repeat this request within 10 minutes of that sign-in", "keep: repeat this request without delete_shopper_account (the shopper account is kept and unlinked)"],
  }, { en: "To delete your shopper account here, sign in to it again with a strong method and link it, or delete it from your shopper account. Nothing was changed.", ar: "لحذف حساب التسوق من هنا، سجّل الدخول إليه مجددا بطريقة قوية واربطه، أو احذفه من حساب التسوق نفسه. لم يتغير شيء." })
}

async function deleteMyAccountInner(c: C, actor: Actor, sessionId: string, confirm: string, reauth?: Reauth, opts: { deleteShopperAccount?: boolean } = {}) {
  if (confirm !== "DELETE") throw new FouladError("invalid_input", 'Send confirm: "DELETE" to delete your account', { reason: "confirmation_required" })
  // platformRole: merchant routes clear platformAdmin (P0 2026-12-05), but the account is still an administrator's.
  if (actor.platformAdmin || actor.platformRole) throw new FouladError("conflict", "Platform administrator accounts must be removed by another administrator", { reason: "platform_admin" })
  const tenants = c.resolve(TENANT_MODULE)
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const access = c.resolve(APP_ACCESS_MODULE)
  // A retry of a deletion that already started (the marker below exists) skips the refusals and the recent-sign-in proof: they were
  // answered by the first call, and the ways to sign in may already be gone, so a retry after 10 minutes must still complete.
  const resuming = await isAccountDeleted(c, actor.id)
  const choice: "keep" | "delete" = opts.deleteShopperAccount === true ? "delete" : "keep"
  const first = await tenants.listTenantMembers({ actor_type: "user", actor_id: actor.id }, { take: 500 })
  if (!resuming) {
    // Early answer (before any proof is asked for); the check under the lock below is the authoritative one.
    const early = await soleOwnerSeats(c, tenants, actor.id, first)
    if (early.tenantIds.length) throw soleOwnerError(early)
    // Erasing the linked shopper account from here needs the shopper's own step-up (strong, recent sign-in at link time). Refused BEFORE anything
    // is changed (before the marker, the proofs and every other step); the default (keep and unlink) is unaffected.
    if (choice === "delete" && (await hasLinkedShopperAccount(c, actor.id)) && !(await shopperDeleteAvailable(c, actor.id))) throw shopperStepUpRequired()
    await requireRecentAuth(c, actor, sessionId, reauth)
  }
  // The lock keys are taken from the memberships read so far; the memberships are read AGAIN inside the lock. If one was added in
  // between (its business is not locked), nothing is changed, the lock is released and the whole step repeats with the wider key set.
  // The person's own account lock is part of the same acquisition: it serialises the marker with every writer that would seat or sign in the person.
  let locked: string[] = Array.from(new Set<string>(first.map((m: any) => m.tenant_id as string)))
  let mine: any[] | null = null
  for (let attempt = 0; attempt < 4 && !mine; attempt++) {
    const keys: string[] = locked
    const out: { widen?: string[]; done?: any[] } = await withTenantOwnerLock(c, keys, async () => {
      const now = await tenants.listTenantMembers({ actor_type: "user", actor_id: actor.id }, { take: 500 })
      const extra = now.map((m: any) => m.tenant_id as string).filter((t: string) => !keys.includes(t))
      if (extra.length) return { widen: [...new Set<string>(extra)] as string[] }
      // Marker FIRST (same SQL transaction as the audit row, so neither can exist without the other): from here on the account is
      // refused everywhere (account-deleted.ts). Only the call that writes the marker writes the audit row; a repeat or a parallel
      // call finds the marker and only resumes the erasure.
      const marked = await isAccountDeleted(c, actor.id)
      if (!marked) {
        const sole = await soleOwnerSeats(c, tenants, actor.id, now)
        if (sole.tenantIds.length) throw soleOwnerError(sole)
        // Only a person with a linked shopper account carries the choice on the marker (everyone else's metadata stays exactly as before).
        // The shopper decision is made HERE, under the owner and account locks, in the same step that writes the marker (a weak link made after the early
        // check cannot be honoured): the customer id and the decision are written with the marker and the later erase uses only those.
        const shopperId = await linkedShopperId(c, actor.id)
        const linked = !!shopperId
        const honoured = choice === "delete" && linked && (await shopperDeleteAvailable(c, actor.id))
        if (choice === "delete" && linked && !honoured) throw shopperStepUpRequired()
        // Seller shops the person is seated on, captured BEFORE the seats are removed: the only vendors whose contact fields are ever cleared (never a bare value match).
        const vendorIds = [...new Set(now.map((m: any) => m.vendor_id).filter(Boolean))] as string[]
        await pg.transaction(async (trx: any) => {
          // The shopper choice is written WITH the marker (the first call's choice is the one that counts; a retry cannot change it) and echoed in the audit row (no personal data).
          const upd = await trx.raw(`update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_deleted_at', ?::text) || case when ?::boolean then jsonb_build_object('sedra_deleted_shopper', ?::text) else '{}'::jsonb end || case when ?::boolean then jsonb_build_object('sedra_deleted_customer_id', ?::text) else '{}'::jsonb end || case when ?::boolean then jsonb_build_object('sedra_deleted_vendors', ?::jsonb) else '{}'::jsonb end || case when ?::boolean then jsonb_build_object('sedra_deleted_qa', true) else '{}'::jsonb end, updated_at = now() where id = ? and deleted_at is null returning id`, [new Date().toISOString(), linked, choice, honoured, shopperId ?? "", vendorIds.length > 0, JSON.stringify(vendorIds), !!actor.qaSession, actor.id])
          if (!upd.rows.length) throw new FouladError("not_found", "Account not found")
          await auditInTransaction(trx, actor, null, "me.account.delete", "sensitive", { shopper_account_choice: choice, linked_shopper_account: linked, shopper_delete_honoured: honoured }, { memberships_removed: now.length })
          // The seats go in the SAME transaction as the marker: a crash can never leave a marked person still counted as an owner.
          await trx.raw(`delete from foulad_tenant_member where actor_type = 'user' and actor_id = ?`, [actor.id])
        })
      } else if (now.length) {
        // Resuming: the seats were removed with the marker; anything found now is a leftover and goes too.
        await pg.raw(`delete from foulad_tenant_member where actor_type = 'user' and actor_id = ?`, [actor.id])
      }
      // Only the owner re-check, the marker and the membership removal run under the lock: no notification or other network call (a hung
      // push would hold the lock, a connection and a holder slot shared with the refund lock).
      return { done: now }
    }, { userIds: [actor.id] })
    if (out.done) mine = out.done
    else locked = [...locked, ...(out.widen ?? [])]
  }
  if (!mine) throw new FouladError("conflict", "Your memberships keep changing. Try again in a moment", { reason: "account_change_in_progress", retryable: true })
  // Any unexpected error after the marker is answered as a stable retryable conflict: the raw error (which can carry personal data
  // in its message) is never logged by sendError, and the retry runs the same steps again.
  const done = await finishAccountDeletion(c, actor.id, actor, { honourShopperChoice: true }).catch((e: any) => {
    if (e instanceof FouladError) throw e
    throw new FouladError("conflict", "Deleting your account was interrupted. Try again in a moment", { reason: "account_deletion_interrupted", retryable: true, cause: String(e?.name ?? "Error") })
  })
  return { deleted: true, user_id: actor.id, memberships_removed: mine.length, sign_in_methods_removed: done.sign_in_methods_removed, sessions_revoked: done.sessions_revoked, shopper_account: done.shopper_account }
}

/**
 * Everything after the marker and the membership removal: AI connections, personal records, avatar, user row, push, act-as, sign-in
 * methods, sessions, final sweep. Idempotent and safe to repeat; called by the person's retry and by the completion job
 * (jobs/complete-account-deletions.ts) for marked accounts nobody retried. `actor` is the person when they call, undefined for the job.
 */
export async function finishAccountDeletion(c: C, userId: string, actor?: Actor, opts: { honourShopperChoice?: boolean } = {}) {
  const access = c.resolve(APP_ACCESS_MODULE)
  const tenants = c.resolve(TENANT_MODULE)
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  // Read AFTER the marker: metadata is read fresh, so a key written before the marker is cleaned too.
  const u = await c.resolve(Modules.USER).retrieveUser(userId)
  // Resumable order: everything that needs the person's own data (identities, email, avatar) runs while the session still works, and
  // the steps that end the person's ability to sign in (identities, sessions) run LAST. A failure in any earlier step answers an
  // error and the same session can simply call again (the marker lets it skip the recent-sign-in proof); the steps are written to
  // be repeated safely.
  // AI connections this person authorized or created stop with the account, found from the connection records (not from the
  // memberships, which a retry no longer has). Strict: a failure stops the deletion with a retryable error and the retry runs it again.
  const { revokeConnectionsOfDeletedUser } = require("./ai-connections")
  try {
    await revokeConnectionsOfDeletedUser(c, userId, actor)
  } catch (e: any) {
    throw new FouladError("conflict", "Your AI connections could not be disconnected yet. Try again", { reason: "ai_connection_revoke_failed", retryable: true })
  }
  // Business integrations the person created stay active; their owners are told (counts only). Best effort: never blocks the deletion.
  await noticeIntegrationsStayActive(c, userId).catch(() => undefined)
  // The linked shopper account is erased only when the person asked for it in THEIR OWN request (honourShopperChoice, passed by deleteMyAccount only;
  // the completion job never passes it). Runs while the person's links and session still work, before the user row is scrubbed.
  await shopperAccountStep(c, userId, opts.honourShopperChoice === true)
  const ids = await access.listAppIdentities({ user_id: userId }, { take: 50 })
  // Only emails Sedra proved are the person's: the account email and the verified emails of their sign-in identities (an unverified identity email is free text).
  const emails = [...new Set([u.email, ...ids.filter((i: any) => i.email_verified).map((i: any) => i.email)].filter(Boolean).map((e: string) => e.toLowerCase()))]
  const removed = await erasePersonalRecords(c, userId, emails)
  // The person's booking profile is now unbookable: tell the owners (counts only) what still points at it. Best effort.
  await noticeStaffReassign(c, userId).catch(() => undefined)
  // The avatar object lives in public storage: a failed delete stops the deletion here (retry), it is never swallowed.
  await dropObjectStrict(u.avatar_url)
  await scrubUserRow(c, userId)
  // Every push token of the person (all pages, enabled or not). A failure is disabled-then-logged, never silent: tokens that could not be deleted are disabled instead.
  await disablePushForUser(c, userId)
  await endActAsGrantsForUser(c, userId, userId, "signed_out")
  await dropPushDevices(c, userId)
  // Last: the ways to sign in. Medusa's own sign-in identities of this user (admin email and password) carry the email as provider identity.
  const { rows: authRows } = await pg.raw(`select id from auth_identity where deleted_at is null and app_metadata->>'user_id' = ?`, [userId])
  if (authRows.length) await c.resolve(Modules.AUTH).deleteAuthIdentities(authRows.map((r: any) => r.id))
  if (ids.length) await access.deleteAppIdentities(ids.map((i: any) => i.id))
  // Sessions (the caller's own too): every one is revoked and loses its device name; the rows stay as security records (hash only).
  const sessions = await allRows((f, o) => access.listAppSessions(f, o), { user_id: userId })
  const open = sessions.filter((s: any) => !s.revoked_at)
  if (sessions.length) await access.updateAppSessions(sessions.map((s: any) => ({ id: s.id, device_name: null, ...(s.revoked_at ? {} : { revoked_at: new Date() }) })))
  // Final sweep, after the sessions ended: a request that was already past the marker check when the marker was written cannot leave a
  // seat, a push token, a personal record, an avatar object or a personal user field behind (all steps are repeatable).
  const late = await tenants.listTenantMembers({ actor_type: "user", actor_id: userId }, { take: 500 })
  if (late.length) await tenants.deleteTenantMembers(late.map((m: any) => m.id))
  const [fin] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  await dropObjectStrict(fin?.avatar_url)
  await erasePersonalRecords(c, userId, emails)
  await dropPushDevices(c, userId)
  await scrubUserRow(c, userId)
  // Finished: the job's back-off note (non-personal) goes with it.
  await pg.raw(`update "user" set metadata = metadata - 'sedra_deleted_vendors' where id = ? and jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_deleted_vendors')`, [userId])
  await pg.raw(`update "user" set metadata = metadata - 'sedra_deletion_job' where id = ? and jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_deletion_job')`, [userId])
  const sm = (await pg.raw(`select metadata->>'sedra_deleted_shopper' as choice, metadata->>'sedra_deleted_shopper_outcome' as outcome from "user" where id = ?`, [userId])).rows[0] ?? {}
  // Every caller (a parallel request, a retry) gets the same answer: the recorded outcome, else the choice still on the marker, else what the single
  // `me.account.delete` audit row says about the first call (a kept account has already lost its marker key, and its link, by the time a repeat runs).
  let shopper_account: "unlinked_kept" | "deleted" | "none" = sm.outcome === "deleted" ? "deleted" : (sm.choice || removed.customer_unlinked) ? "unlinked_kept" : "none"
  if (shopper_account === "none") {
    const first = (await pg.raw(`select input_redacted->>'linked_shopper_account' as linked from foulad_audit_log where capability = 'me.account.delete' and actor_id = ? order by created_at limit 1`, [userId])).rows[0]
    if (first?.linked === "true") shopper_account = "unlinked_kept"
  }
  // A kept shopper account leaves no extra marker behind (the choice only steers a deletion that is still running); a deleted one keeps its tombstone.
  if (sm.choice === "keep") await pg.raw(`update "user" set metadata = metadata - 'sedra_deleted_shopper' where id = ?`, [userId])
  return { sign_in_methods_removed: ids.length, sessions_revoked: open.length, shopper_account }
}

/** Sets non-personal markers in the user's metadata with plain SQL (Medusa merges metadata; `onlyIfAbsent` never overwrites an earlier value). */
async function setUserMeta(pg: any, userId: string, kv: Record<string, string>, onlyIfAbsent = false) {
  for (const [k, v] of Object.entries(kv)) {
    await pg.raw(`update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(?::text, ?::text) where id = ? ${onlyIfAbsent ? "and not jsonb_exists(coalesce(metadata, '{}'::jsonb), ?)" : ""}`, onlyIfAbsent ? [k, v, userId, k] : [k, v, userId])
  }
}

/**
 * Erases the linked shopper account through the existing customer deletion (`eraseCustomer`) when the marker says the person chose it
 * (`sedra_deleted_shopper = delete`, written with the marker) and `honour` is true. The customer id is NEVER taken from a request: it is the
 * user's own `sedra_customer_id`, accepted only when the customer links back to this person (`sedra_merchant_user_id`), and is then stored
 * (`sedra_deleted_customer_id`) BEFORE the erasure so a retry after a partial erasure (the customer's link is replaced by the erasure)
 * finds the same, already verified customer. `sedra_deleted_shopper_outcome = deleted` is written only after the erasure returned; a repeat skips it.
 * Failure: retryable 409 `shopper_account_delete_failed`; the deletion stops there and the same session retries.
 */
async function shopperAccountStep(c: C, userId: string, honour: boolean) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const readMeta = async () => (await pg.raw(`select metadata->>'sedra_deleted_shopper' as choice, metadata->>'sedra_deleted_shopper_outcome' as outcome, metadata->>'sedra_deleted_customer_id' as cid from "user" where id = ?`, [userId])).rows[0] ?? {}
  // Only what the marker transaction decided counts: the customer id and the choice were written there (under the owner and account locks, after the step-up
  // check); nothing is derived from the link again. A marker without a customer id has nothing to erase.
  const peek = await readMeta()
  if (peek.outcome === "deleted" || peek.choice !== "delete" || !peek.cid) return
  // Exactly once without holding a connection: one conditional UPDATE claims the step (expires after 2 minutes, so a crashed caller never blocks it). A caller
  // that does not get the claim answers a retryable 409 at once (the job just leaves it for its next run); the claim holder re-reads the outcome after taking it.
  const claim = `claim_${Date.now().toString(36)}${crypto.randomBytes(5).toString("hex")}`
  const got = (await pg.raw(
    `update "user" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_shopper_claim', jsonb_build_object('id', ?::text, 'at', now()::text))
      where id = ? and (not jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_shopper_claim') or (metadata->'sedra_shopper_claim'->>'at')::timestamptz < now() - interval '2 minutes') returning id`, [claim, userId])).rows.length > 0
  if (!got) {
    if (!honour) return
    throw new FouladError("conflict", "Another request is already deleting your shopper account. Try again in a moment", { reason: "account_change_in_progress", retryable: true })
  }
  try {
    const m = await readMeta()
    if (m.outcome === "deleted" || m.choice !== "delete" || !m.cid) return
    if (!honour) {
      // The person asked to delete it, but only the completion job is finishing the deletion: the job never deletes a shopper account.
      await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: "sedra", tenant_id: null, capability: "me.account.shopper_delete_skipped", action_class: "sensitive", status: "denied", channel: "system", input_redacted: { user_id: userId, reason: "job_never_deletes_shopper" } as any, result_summary: { shopper_account: "unlinked_kept" } as any } as any).catch(() => undefined)
      return
    }
    try {
      // eraseCustomer is itself atomic and safe to repeat (one pseudonym, one audit row), so a retry after a crash between the erase and the outcome converges.
      const { eraseCustomer } = require("./customers")
      await eraseCustomer(c, m.cid, "DELETE")
    } catch {
      throw new FouladError("conflict", "Your shopper account could not be deleted yet. Try again", { reason: "shopper_account_delete_failed", retryable: true })
    }
    await setUserMeta(pg, userId, { sedra_deleted_shopper_outcome: "deleted" })
  } finally {
    await pg.raw(`update "user" set metadata = metadata - 'sedra_shopper_claim' where id = ? and metadata->'sedra_shopper_claim'->>'id' = ?`, [userId, claim]).catch(() => undefined)
  }
}

/** Preview of the deletion for the signed-in person (GET /me/delete-preview): read only, no audit row, nothing changes. */
export async function deletePreview(c: C, actor: Actor) {
  const tenants = c.resolve(TENANT_MODULE)
  const mine = await tenants.listTenantMembers({ actor_type: "user", actor_id: actor.id }, { take: 500 })
  const sole = await soleOwnerSeats(c, tenants, actor.id, mine)
  const err = sole.tenantIds.length ? soleOwnerError(sole).details as any : null
  const staying = await stayingActiveByBusiness(c, actor.id)
  return previewBody({
    blockers: {
      sole_owner: { tenant_ids: sole.tenantIds, vendor_ids: sole.vendorIds, kind: err?.kind ?? null, reasons: err?.reasons ?? [] },
      platform_admin: !!(actor.platformAdmin || actor.platformRole),
    },
    linked_shopper_account: await hasLinkedShopperAccount(c, actor.id),
    shopper_delete_available: await shopperDeleteAvailable(c, actor.id),
    staying_active: { integration: staying.reduce((n, b) => n + b.integration, 0), gateway: staying.reduce((n, b) => n + b.gateway, 0) },
  })
}

/** Deletes every push token of the person (all pages); tokens that cannot be deleted stay disabled (disablePushForUser ran before). */
async function dropPushDevices(c: C, userId: string) {
  const access = c.resolve(APP_ACCESS_MODULE)
  for (let page = 0; page < 40; page++) {
    const devices = await access.listPushDevices({ user_id: userId }, { take: 500 }).catch(() => [])
    if (!devices.length) break
    const gone = await access.deletePushDevices(devices.map((d: any) => d.id)).then(() => true, () => false)
    if (!gone) break
  }
}

/**
 * The user row keeps its id (audit history) but no personal field: pseudonymous email, no names, no avatar, metadata only from the
 * allow-list (the marker is kept). Reads the row fresh and writes only when something personal is left, so it can run again as a sweep.
 */
async function scrubUserRow(c: C, userId: string) {
  const [u] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  if (!u) return
  const metadata: Record<string, any> = {}
  // Medusa MERGES metadata into the stored object (utils mergeMetadata): a key is removed only by sending the empty string.
  for (const [k, v] of Object.entries(u.metadata ?? {})) if (!KEEP_USER_METADATA.has(k) && v !== "") metadata[k] = ""
  const pseudonymous = String(u.email).endsWith("@users.sedra.invalid")
  if (pseudonymous && !u.first_name && !u.last_name && !u.avatar_url && !Object.keys(metadata).length) return
  const pseudonym = pseudonymous ? u.email : `deleted.${crypto.randomBytes(8).toString("hex")}@users.sedra.invalid`
  await updateUsersWorkflow(c).run({ input: { updates: [{ id: userId, email: pseudonym, first_name: null, last_name: null, avatar_url: null, metadata }] } as any })
}

/**
 * Removes or anonymises every secondary record of the person's personal data. What is NOT touched, by design (financial and
 * audit records, opaque user-id references): see docs/account-deletion.md. Idempotent, and run while the person can still sign in, so a retry after a partial failure completes it.
 */
async function erasePersonalRecords(c: C, userId: string, emails: string[]) {
  const access = c.resolve(APP_ACCESS_MODULE)
  const onboarding = c.resolve(ONBOARDING_MODULE)
  const helpdesk = c.resolve(HELPDESK_MODULE)
  const out: Record<string, number> = {}
  const del = async (key: string, svc: any, name: string, filter: any) => {
    const rows = await allRows((f, o) => svc[`list${name}s`](f, o), filter)
    if (rows.length) await svc[`delete${name}s`](rows.map((r: any) => r.id))
    out[key] = rows.length
  }
  await del("notifications_removed", access, "AppNotification", { user_id: userId })
  await del("usernames_removed", access, "Username", { owner_type: "person", owner_id: userId })
  await del("held_usernames_removed", access, "Username", { owner_type: "person", previous_owner_id: userId })
  // A seller shop's contact phone or email is cleared ONLY on a shop the person was seated on (ids captured with the marker BEFORE the seats were removed,
  // `sedra_deleted_vendors`) AND only when it equals a value of the person's own that Sedra verified (numbers they verified, addresses of their sign-in
  // identities). Never a bare value match across businesses, and never the unverified profile phone (free text). Collected and cleared BEFORE the
  // verification rows are erased, so a retry does not lose the numbers (digits and a leading plus on both sides).
  const normPhone = (v: any) => (typeof v === "string" ? v.replace(/[^0-9+]/g, "") : "")
  const pg0 = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const [scopeRow] = (await pg0.raw(`select metadata->'sedra_deleted_vendors' as v from "user" where id = ?`, [userId])).rows
  const vendorScope: string[] = Array.isArray(scopeRow?.v) ? scopeRow.v.filter((x: any) => typeof x === "string") : []
  {
    const verified = await allRows((f, o) => onboarding.listPhoneVerifications(f, o), { user_id: userId })
    const phones = [...new Set(verified.map((r: any) => normPhone(r.phone_e164)).filter((v: string) => v.length >= 6))]
    const vph = phones.length && vendorScope.length ? (await pg0.raw(`update foulad_vendor set phone = null, updated_at = now() where deleted_at is null and id = any(?) and phone is not null and regexp_replace(phone, '[^0-9+]', '', 'g') = any(?) returning id`, [vendorScope, phones])).rows as any[] : []
    out.vendor_contact_phones_cleared = vph.length
  }
  await del("phone_verifications_removed", onboarding, "PhoneVerification", { user_id: userId })
  await del("helpdesk_read_states_removed", helpdesk, "HelpdeskReadState", { user_id: userId })
  await del("theme_favourites_removed", c.resolve(WEBSITE_MODULE), "ThemeFavourite", { user_id: userId })
  // Invitations: the address the person accepted with, and invitations still waiting for any address of theirs.
  const inv = [
    ...(await allRows((f, o) => access.listInvitations(f, o), { accepted_by: userId })),
    ...(emails.length ? (await allRows((f, o) => access.listInvitations(f, o), { email: emails })) : []),
  ]
  const invSeen = [...new Map(inv.map((i: any) => [i.id, i])).values()].filter((i: any) => i.email)
  if (invSeen.length) await access.updateInvitations(invSeen.map((i: any) => ({ id: i.id, email: null, ...(i.status === "pending" ? { status: "revoked" } : {}) })))
  out.invitations_anonymised = invSeen.length
  const apps = (await allRows((f, o) => access.listVendorApplications(f, o), { applicant_user_id: userId }))
  if (apps.length) await access.updateVendorApplications(apps.map((a: any) => ({ id: a.id, applicant_email: null, phone: null })))
  // Pending applications are withdrawn by a CONDITIONAL write (still pending), never from an earlier read over a decision made meanwhile.
  await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update foulad_vendor_application set status = 'withdrawn', updated_at = now() where applicant_user_id = ? and status = 'pending' and deleted_at is null`, [userId])
  out.vendor_applications_anonymised = apps.length
  const onb = await allRows((f, o) => onboarding.listOnboardingApplications(f, o), { user_id: userId })
  const drafts = onb.filter((a: any) => !a.tenant_id && a.status !== "provisioning" && a.status !== "provisioned")
  if (drafts.length) await onboarding.deleteOnboardingApplications(drafts.map((a: any) => a.id))
  const kept = onb.filter((a: any) => !drafts.includes(a) && a.data?.personal)
  if (kept.length) await onboarding.updateOnboardingApplications(kept.map((a: any) => ({ id: a.id, data: { ...a.data, personal: null } })))
  out.onboarding_applications_cleaned = drafts.length + kept.length
  const reg = await allRows((f, o) => onboarding.listRegistrationInvitations(f, o), { used_by: userId })
  if (reg.length) await onboarding.updateRegistrationInvitations(reg.map((r: any) => ({ id: r.id, email: null, phone_e164: null, note: null })))
  out.registration_invitations_anonymised = reg.length
  const msgs = (await allRows((f, o) => helpdesk.listHelpdeskMessages(f, o), { sender_id: userId, sender_type: "person" })).filter((m: any) => m.sender_name)
  if (msgs.length) await helpdesk.updateHelpdeskMessages(msgs.map((m: any) => ({ id: m.id, sender_name: null })))
  out.helpdesk_sender_names_cleared = msgs.length
  // Replay cache of this person's requests (key `user:<id>`): the stored response can echo their own data, so it is redacted; the row (key, capability, request hash) stays.
  // (Plain SQL: the module update would MERGE the json into the stored response instead of replacing it.)
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const idem = (await pg.raw(`update foulad_idempotency_record set response = ?::jsonb, updated_at = now() where actor_id = ? and deleted_at is null and coalesce(response->>'redacted', '') <> 'true' returning id`, [JSON.stringify({ redacted: true, reason: "account_deleted" }), `user:${userId}`])).rows as any[]
  out.idempotency_responses_redacted = idem.length
  // Name copies that are not needed once the opaque id is kept (plain SQL: the rows' own timestamps, amounts, ids and ledger fields are not touched).
  // KEPT on purpose: foulad_payment_record.recorded_by_name and foulad_expense_event.actor_name (append-only financial audit history, see docs/account-deletion.md).
  const exp = (await pg.raw(`update foulad_expense set created_by_name = ? where created_by = ? and created_by_name is not null and created_by_name <> ? returning id`, [FORMER_MEMBER_LABEL, userId, FORMER_MEMBER_LABEL])).rows as any[]
  out.expense_name_copies_replaced = exp.length
  // The person's own booking staff profile: neutral name, no bio, no longer bookable (the person is gone). Bookings keep only the staff id.
  const staff = (await pg.raw(`update foulad_booking_staff set display_name = ?, title = null, bio = null, specialties = null, bookable = false, status = 'inactive', updated_at = now() where user_id = ? and deleted_at is null and (display_name <> ? or title is not null or bio is not null or specialties is not null or bookable or status <> 'inactive') returning id`, [FORMER_MEMBER_LABEL, userId, FORMER_MEMBER_LABEL])).rows as any[]
  out.booking_staff_profiles_anonymised = staff.length
  // Verification documents: the sealed content stays under its legal retention; only the file name the person typed (may be a name) goes.
  const vdocs = (await pg.raw(`update foulad_verification_document set filename = null where uploaded_by = ? and filename is not null returning id`, [userId])).rows as any[]
  out.verification_filenames_cleared = vdocs.length
  // A vendor's contact email only on a shop the person was seated on and only where it is one of the person's own addresses (see the scope note above).
  // Own values only from what Sedra proved: the account's email and the verified emails of its sign-in identities (an unverified identity email is free text).
  let vend: any[] = []
  if (vendorScope.length) {
    const [selfU] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
    const idents = await allRows((f, o) => access.listAppIdentities(f, o), { user_id: userId })
    const own = [...new Set([selfU?.email, ...idents.filter((i: any) => i.email_verified).map((i: any) => i.email)].filter(Boolean).map((e: string) => e.trim().toLowerCase()))]
    if (own.length) vend = (await pg.raw(`update foulad_vendor set contact_email = null, updated_at = now() where deleted_at is null and id = any(?) and lower(trim(contact_email)) = any(?) returning id`, [vendorScope, own])).rows as any[]
  }
  out.vendor_contact_emails_cleared = vend.length
  // Helpdesk attachments the person uploaded: the file name (it can be a name) becomes the neutral default "file"; the stored file stays with the conversation (a record of it).
  // The column is required, so it cannot be null. Keyed by uploader id and not by party, so it never touches another person's upload.
  const att = (await pg.raw(`update foulad_helpdesk_attachment set filename = 'file', updated_at = now() where uploaded_by = ? and deleted_at is null and filename <> 'file' returning id`, [userId])).rows as any[]
  out.helpdesk_attachment_filenames_cleared = att.length
  // Linked shopping account: unlinked in both directions, never erased here (the shopper deletes it through its own route).
  const users = c.resolve(Modules.USER)
  const [self] = await users.listUsers({ id: userId }, { take: 1 })
  const customerId = self?.metadata?.sedra_customer_id
  if (customerId) {
    const customers = c.resolve(Modules.CUSTOMER)
    const cu = await customers.retrieveCustomer(customerId).catch(() => null)
    // Only a link that holds in both directions counts (a one-directional pointer is just removed from the user and the customer is untouched).
    if (cu?.metadata?.sedra_merchant_user_id === userId) {
      await customers.updateCustomers(cu.id, { metadata: { sedra_merchant_user_id: "" } })
      out.customer_unlinked = 1
    }
  }
  return out
}
