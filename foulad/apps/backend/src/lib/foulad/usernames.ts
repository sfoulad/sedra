import type { MedusaContainer } from "@medusajs/framework/types"
import { APP_ACCESS_MODULE } from "../../modules/app-access"
import { FouladError } from "./errors"
import { rateLimit } from "./rate-limit"
import { SPECIALIST_DEFAULTS } from "./specialist-identity"

/**
 * Platform usernames (Helpdesk H3, docs/contracts/helpdesk.md section 9): one per person, exact lookup only,
 * 30 day change cooldown, 30 day hold on a released name, reserved words refused.
 */
const DAY = 86_400_000
export const USERNAME_CHANGE_COOLDOWN_MS = 30 * DAY
export const USERNAME_HOLD_MS = 30 * DAY
export const USERNAME_LOOKUPS_PER_HOUR = 30

const LATIN = /^[a-z0-9_.]{3,30}$/
const ARABIC = /^[\u0621-\u064A\u0660-\u0669\u06F0-\u06F9\u066E\u06A9\u06CC0-9_.]{3,30}$/
const ARABIC_LETTER = /[؀-ۿ]/
const LATIN_LETTER = /[a-z]/

const RESERVED = [
  "sedra", "admin", "administrator", "support", "help", "official", "staff", "system", "root", "moderator",
  "سيدرا", "مسؤول", "ادمن", "دعم", "مساعدة", "رسمي", "موظف", "نظام",
  // Specialist role keys and default names (English and Arabic) come from the identity table, never from literals.
  ...SPECIALIST_DEFAULTS.flatMap((d) => [d.key, d.default_name.en, d.default_name.ar]),
]

export type UsernameReason = "invalid" | "reserved" | "taken" | "too_soon"

/** Uniqueness form: lowercase, Arabic alef forms, ta marbuta and ya folded, tashkeel and tatweel removed. */
export function foldUsername(input: string) {
  return input.normalize("NFKC").trim().toLowerCase()
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[آأإٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/[ىيی]/g, "ي")
}

export function validateUsername(input: unknown): { ok: true; key: string; username: string } | { ok: false; reason: UsernameReason } {
  if (typeof input !== "string") return { ok: false, reason: "invalid" }
  const username = input.normalize("NFKC").trim()
  const folded = foldUsername(username)
  const arabic = ARABIC_LETTER.test(folded)
  const latin = LATIN_LETTER.test(folded)
  if (arabic && latin) return { ok: false, reason: "invalid" }
  if (!(arabic ? ARABIC.test(folded) : LATIN.test(folded))) return { ok: false, reason: "invalid" }
  if (/^[._]|[._]$|\.\./.test(folded)) return { ok: false, reason: "invalid" }
  if (/^[0-9]+$/.test(folded) && !arabic) return { ok: false, reason: "invalid" }
  if (RESERVED.some((w) => foldUsername(w) === folded)) return { ok: false, reason: "reserved" }
  return { ok: true, key: folded, username: username.toLowerCase() }
}

type C = MedusaContainer
const svc = (c: C) => c.resolve(APP_ACCESS_MODULE) as any

async function current(c: C, ownerType: "person" | "customer", ownerId: string) {
  const [row] = await svc(c).listUsernames({ owner_type: ownerType, owner_id: ownerId }, { take: 1 })
  return row ?? null
}

/** Why `key` cannot be claimed by this owner right now, or null when it can. */
async function blocker(c: C, ownerType: "person" | "customer", ownerId: string, key: string): Promise<UsernameReason | null> {
  const [row] = await svc(c).listUsernames({ key }, { take: 1 })
  if (row) {
    const mine = row.owner_id === ownerId && row.owner_type === ownerType
    const heldByMe = !row.owner_id && row.previous_owner_id === ownerId
    const holdOver = !row.owner_id && row.held_until && new Date(row.held_until).getTime() <= Date.now()
    if (!mine && !heldByMe && !holdOver) return "taken"
  }
  const own = await current(c, ownerType, ownerId)
  if (own && own.key !== key && Date.now() - new Date(own.claimed_at).getTime() < USERNAME_CHANGE_COOLDOWN_MS) return "too_soon"
  return null
}

export async function checkUsername(c: C, ownerType: "person" | "customer", ownerId: string, input: unknown) {
  const v = validateUsername(input)
  if (!v.ok) return { available: false, reason: v.reason }
  const reason = await blocker(c, ownerType, ownerId, v.key)
  return reason ? { available: false, reason } : { available: true }
}

/** The username an owner holds, or null (for conversation parties). */
export async function usernameOf(c: C, ownerType: "person" | "customer", ownerId: string | null | undefined): Promise<string | null> {
  if (!ownerId) return null
  return ((await current(c, ownerType, ownerId))?.username as string | undefined) ?? null
}

export async function getMyUsername(c: C, ownerType: "person" | "customer", ownerId: string) {
  const own = await current(c, ownerType, ownerId)
  if (!own) return { username: null, discoverable: true, can_change_at: null }
  return {
    username: own.username as string,
    discoverable: !!own.discoverable,
    can_change_at: new Date(new Date(own.claimed_at).getTime() + USERNAME_CHANGE_COOLDOWN_MS).toISOString(),
  }
}

const REASON_MESSAGE: Record<UsernameReason, string> = {
  invalid: "Usernames are 3 to 30 characters: letters, digits, underscore or dot, in one script, with no leading, trailing or doubled dot.",
  reserved: "This username is reserved.",
  taken: "This username is not available.",
  too_soon: "A username can be changed once every 30 days.",
}

export async function claimUsername(c: C, ownerType: "person" | "customer", ownerId: string, input: unknown) {
  const v = validateUsername(input)
  if (!v.ok) throw new FouladError("invalid_input", REASON_MESSAGE[v.reason], { reason: v.reason })
  const reason = await blocker(c, ownerType, ownerId, v.key)
  if (reason) throw new FouladError(reason === "too_soon" ? "forbidden" : "conflict", REASON_MESSAGE[reason], { reason })
  const s = svc(c)
  const now = new Date()
  const own = await current(c, ownerType, ownerId)
  if (own && own.key === v.key) {
    if (own.username !== v.username) await s.updateUsernames({ id: own.id, username: v.username })
    return getMyUsername(c, ownerType, ownerId)
  }
  const [existing] = await s.listUsernames({ key: v.key }, { take: 1 })
  if (own) await s.updateUsernames({ id: own.id, owner_id: null, previous_owner_id: ownerId, held_until: new Date(now.getTime() + USERNAME_HOLD_MS) })
  if (existing) await s.updateUsernames({ id: existing.id, username: v.username, owner_type: ownerType, owner_id: ownerId, previous_owner_id: null, held_until: null, claimed_at: now, discoverable: own ? own.discoverable : true })
  else await s.createUsernames({ key: v.key, username: v.username, owner_type: ownerType, owner_id: ownerId, discoverable: own ? own.discoverable : true, claimed_at: now })
  return getMyUsername(c, ownerType, ownerId)
}

export async function setDiscoverable(c: C, ownerType: "person" | "customer", ownerId: string, discoverable: boolean) {
  const own = await current(c, ownerType, ownerId)
  if (!own) throw new FouladError("not_found", "Claim a username first.", { reason: "no_username" })
  await svc(c).updateUsernames({ id: own.id, discoverable })
  return getMyUsername(c, ownerType, ownerId)
}

/**
 * Exact lookup (never a search): username, display name and type only. 30 per hour per person. Not discoverable and
 * unknown names answer the same 404 so a lookup cannot probe who has opted out.
 */
export async function lookupUsername(c: C, lookerId: string, input: unknown, displayName: (ownerType: "person" | "customer", ownerId: string) => Promise<string | null>) {
  const rl = rateLimit(`username-lookup:${lookerId}`, USERNAME_LOOKUPS_PER_HOUR, 3_600_000)
  if (!rl.allowed) throw new FouladError("rate_limited", "Too many username lookups. Try again later.", { retry_after_ms: rl.retryAfterMs ?? 3_600_000 })
  const v = validateUsername(input)
  const notFound = () => new FouladError("not_found", "No one was found with this username.", { reason: "username_not_found" })
  if (!v.ok) throw notFound()
  const [row] = await svc(c).listUsernames({ key: v.key }, { take: 1 })
  if (!row || !row.owner_id || !row.discoverable) throw notFound()
  return { username: row.username as string, display_name: await displayName(row.owner_type, row.owner_id), type: row.owner_type as "person" | "customer" }
}
