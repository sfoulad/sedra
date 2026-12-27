import { featureEnabled } from "./feature-flags"
export type Role = "viewer" | "operator" | "manager" | "owner"
export const ROLE_RANK: Record<Role, number> = { viewer: 1, operator: 2, manager: 3, owner: 4 }

/** Every scope an API client can be granted. Capabilities each require one. */
export const ALL_SCOPES = [
  "platform:read",
  // People-only (2026-12-01, D7): app telemetry and similar records written by the signed-in person. Never offered to
  // or granted to API clients or AI connections (PEOPLE_ONLY_SCOPES).
  "platform:write",
  "catalog:read",
  "catalog:write",
  "inventory:read",
  "inventory:write",
  "orders:read",
  "orders:write",
  "customers:read",
  // Customer record writes and proposals (2026-12-25): classification, business customers, contact, consent and notes.
  // Deliberately separate from customers:read; connections approved earlier do not hold it until their owner adds it.
  "customers:write",
  "promotions:read",
  "promotions:write",
  "reports:read",
  "storefront:read",
  "storefront:write",
  "payments:sensitive",
  "operations:read",
  "bookings:read",
  "bookings:write",
  // AI Business Partner: shared business memory, objectives, decisions and continuity (docs/ai-business-partner.md).
  "memory:read",
  "memory:write",
] as const
export type Scope = (typeof ALL_SCOPES)[number]

export const READ_ONLY_SCOPES: Scope[] = ALL_SCOPES.filter((s) => s.endsWith(":read")) as Scope[]

/** Scopes of functionality behind a release flag (feature-flags.ts): not offered or granted while it is off. */
export const WORKSPACE_SCOPES: readonly Scope[] = ["memory:read", "memory:write"]
/** A credential whose every scope is a read scope. It never runs or proposes a change (pipeline.ts, merchant-only.ts). */
export const readOnlyCredential = (actor: Pick<Actor, "type" | "scopes">) =>
  actor.type === "api_client" && actor.scopes !== "*" && actor.scopes.every((s) => s.endsWith(":read"))
/** Scopes only people hold (app sessions carry every scope); never offered or granted to credentials. */
export const PEOPLE_ONLY_SCOPES: readonly Scope[] = ["platform:write"]
/** Scopes a credential may be granted: every scope except the people-only ones. */
export const GRANTABLE_SCOPES: Scope[] = ALL_SCOPES.filter((s) => !PEOPLE_ONLY_SCOPES.includes(s))
/** The given scopes minus people-only ones and those whose feature is off (SEDRA_BUSINESS_WORKSPACE unset = memory scopes are not offered). */
export function offeredScopes(scopes: readonly Scope[], env: NodeJS.ProcessEnv = process.env): Scope[] {
  const s = scopes.filter((x) => !PEOPLE_ONLY_SCOPES.includes(x))
  return featureEnabled("business_workspace", env) ? s : s.filter((x) => !WORKSPACE_SCOPES.includes(x))
}

export type Actor = {
  /** "system": Core's own Living Workforce specialist actors (lib/foulad/workforce/actor.ts), server-side only. */
  type: "api_client" | "user" | "device" | "system"
  id: string
  name?: string
  scopes: Scope[] | "*"
  platformAdmin: boolean
  /** tenant_id -> role */
  memberships: Record<string, Role>
  /** tenant_id -> vendor_id for marketplace vendor seats (restricts access to that vendor's data) */
  vendorScopes?: Record<string, string>
  /**
   * The workspace this request runs in (P0 2026-12-05, docs/security-standards.md "Tenant authorization"):
   * - "merchant": every merchant route, for everyone. Only memberships count; platform powers are dropped.
   * - "platform": platform administration routes only (superAdmin app routes, platform-only capabilities). Audited.
   */
  context?: "merchant" | "platform"
  /** The person is a platform administrator. Grants nothing by itself: platform powers need the platform context. */
  platformRole?: boolean
  /** Merchant View was asked for explicitly (X-Sedra-Context: merchant): the person sees the app as a merchant, platform status hidden. */
  merchantView?: boolean
  /** Signed in with the QA secret (qa-auth.ts): always confined to test businesses, tagged in the audit log. */
  qaSession?: boolean
  /** The app session id of a QA session: credentials issued in it are tagged, so the same session may revoke them. */
  qaSessionId?: string
  /** Developer sign-in (simulator/CI path; never unrestricted in production): QA tooling, so test-business approvals stay visible (qa-visibility.ts). */
  devSession?: boolean
  /** Confined to test businesses (QA sessions, developer sessions on production); kept across approvals. */
  testConfined?: boolean
  /** API credentials: a test credential (qa-scope.ts), usable on permanent QA businesses only. */
  qaCredential?: boolean
  /** API credentials: businesses where a test credential holds a seat but must be refused (403 qa_credential_scope). */
  qaBlockedTenants?: string[]
  /**
   * "Act as Business" (act-as.ts, docs/contracts/act-as-business.md): set only by applyActAs when a platform
   * administrator presents a valid X-Sedra-Act-As grant. The actor then holds `memberships[tenantId]` (manager, or a
   * higher real role) in that one business, no vendor scope, and every audit row carries the grant id.
   */
  actingAs?: { grantId: string; tenantId: string }
}

/**
 * Separates merchant operations from platform administration. A merchant route (the default) evaluates every person,
 * platform administrators included, by their memberships only: platform administrator status never silently opens
 * another merchant's workspace. Platform powers apply only on routes that declare platform administration
 * (`opts.platform`), and only when the person is a platform administrator and did not ask for Merchant View
 * (X-Sedra-Context: merchant, or ?context=merchant). API credentials, devices and system actors are unchanged.
 */
export function withRequestContext(actor: Actor, headers: Record<string, any> = {}, query: Record<string, any> = {}, opts: { platform?: boolean } = {}): Actor {
  if (actor.type !== "user") return actor
  const role = actor.platformAdmin || actor.platformRole === true
  const v = String(headers["x-sedra-context"] ?? query?.context ?? "").toLowerCase()
  if (opts.platform && role && v !== "merchant") return { ...actor, platformAdmin: true, platformRole: true, context: "platform" }
  return { ...actor, platformAdmin: false, platformRole: role, context: "merchant", ...(v === "merchant" ? { merchantView: true } : {}) }
}

export function vendorScopeIn(actor: Actor, tenantId: string): string | null {
  if (actor.platformAdmin) return null
  return actor.vendorScopes?.[tenantId] ?? null
}

export function hasScope(actor: Actor, scope: Scope) {
  return actor.scopes === "*" || actor.scopes.includes(scope)
}

export function roleIn(actor: Actor, tenantId: string): Role | null {
  if (actor.platformAdmin) return "owner"
  return actor.memberships[tenantId] ?? null
}

export function hasRole(actor: Actor, tenantId: string, min: Role) {
  const r = roleIn(actor, tenantId)
  return !!r && ROLE_RANK[r] >= ROLE_RANK[min]
}
