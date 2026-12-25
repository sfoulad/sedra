import { z } from "zod"
import { TENANT_MODULE } from "../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FouladError } from "./errors"
import { ALL_SCOPES, GRANTABLE_SCOPES, READ_ONLY_SCOPES, hasRole, offeredScopes, type Actor, type Scope } from "./authz"
import { apiClientsOfTenants, issueApiClient } from "./api-clients"
import { generateSecret, hashSecret, parseToken, safeEqualHex } from "./keys"
import { ACCESS, type Access } from "./ai-connections"
import { notifyUsers } from "./push"
import { isTestBusiness } from "./test-business"
import { assertStaffPhone } from "./tenant-access"
import { merchantOnlyActor } from "./merchant-only"
import { consentCoverage } from "./ai-consent-coverage"

/** Merchant View for consent (ADR 0015): only real memberships and roles count, never platform administration. */
const merchantContext = (a: Actor): Actor => ({ ...merchantOnlyActor(a), context: "merchant" })

/**
 * OAuth 2.1 login and consent for AI assistants (MCP clients such as Claude and ChatGPT).
 *
 * The Sedra MCP gateway runs the OAuth 2.1 protocol (PKCE, dynamic client registration, tokens). The person signs
 * in with their existing Sedra account (Apple, Google, email code, phone when available) and then, in Core, chooses
 * the business, the access level and the permissions. Approving creates an ordinary scoped AI connection (an API
 * client of kind ai_assistant): listed in the Sedra app, audited, editable and revocable. Human-approval policies
 * still apply to every call (money, publishing, prices and other sensitive changes become approvals).
 * The one-time connect code from the Sedra app remains an alternative way to authorize.
 */
type C = any

const OPERATOR_SCOPES = GRANTABLE_SCOPES.filter((s) => s !== "payments:sensitive")
export const presetScopes = (a: Access, env: NodeJS.ProcessEnv = process.env): readonly Scope[] => offeredScopes(a === "read_only" ? READ_ONLY_SCOPES : OPERATOR_SCOPES, env)

export const SCOPE_INFO: Record<Scope, { en: string; ar: string; group: string }> = {
  "platform:read": { en: "See which businesses and features you can use", ar: "عرض الأنشطة والميزات المتاحة", group: "business" },
  "platform:write": { en: "Record app usage (people only; never granted to AI connections)", ar: "تسجيل استخدام التطبيق (للأشخاص فقط، لا يُمنح لاتصالات الذكاء الاصطناعي)", group: "business" },
  "catalog:read": { en: "Read products, categories and prices", ar: "قراءة المنتجات والفئات والأسعار", group: "catalog" },
  "catalog:write": { en: "Create and edit products (price changes need your approval)", ar: "إنشاء المنتجات وتعديلها (تغيير الأسعار يحتاج موافقتك)", group: "catalog" },
  "inventory:read": { en: "Read stock levels and locations", ar: "قراءة المخزون والمواقع", group: "inventory" },
  "inventory:write": { en: "Update stock and locations", ar: "تحديث المخزون والمواقع", group: "inventory" },
  "orders:read": { en: "Read orders (customer contacts are masked)", ar: "قراءة الطلبات (بيانات التواصل مخفية)", group: "orders" },
  "orders:write": { en: "Update orders and shipping, and prepare finance, purchasing, bank and payment records (cancellations, money and accounting actions need your approval)", ar: "تحديث الطلبات والشحن وتجهيز سجلات المالية والمشتريات والبنك والمدفوعات (الإلغاء والإجراءات المالية والمحاسبية تحتاج موافقتك)", group: "orders" },
  "customers:read": { en: "Read customers (contact details masked)", ar: "قراءة العملاء (بيانات التواصل مخفية)", group: "customers" },
  "customers:write": { en: "Add business customers and set a customer's type (changing contact details, consent or blocking needs your approval)", ar: "إضافة عملاء الأعمال وتحديد نوع العميل (تعديل بيانات التواصل أو الموافقة أو الحظر يحتاج موافقتك)", group: "customers" },
  "promotions:read": { en: "Read promotions", ar: "قراءة العروض", group: "marketing" },
  "promotions:write": { en: "Create and edit promotions", ar: "إنشاء العروض وتعديلها", group: "marketing" },
  "reports:read": { en: "Read sales, finance and accounting reports: invoices, expenses, purchasing, bank matching and VAT", ar: "قراءة تقارير المبيعات والمالية والمحاسبة: الفواتير والمصروفات والمشتريات والمطابقة البنكية وضريبة القيمة المضافة", group: "reports" },
  "storefront:read": { en: "Read the website, media, domains and marketing campaigns", ar: "قراءة الموقع والوسائط والنطاقات والحملات التسويقية", group: "website" },
  "storefront:write": { en: "Edit the website draft and media, create preview links and re-check domains (publishing needs your approval)", ar: "تعديل مسودة الموقع والوسائط وإنشاء روابط المعاينة وإعادة فحص النطاقات (النشر يحتاج موافقتك)", group: "website" },
  "payments:sensitive": { en: "Sensitive payment operations (never granted to AI assistants)", ar: "عمليات الدفع الحساسة (لا تمنح للمساعدين)", group: "payments" },
  "operations:read": { en: "Read setup status, activity and approvals", ar: "قراءة حالة الإعداد والنشاط والموافقات", group: "business" },
  "proposals:create": { en: "Send proposals for you to approve (nothing changes until you approve; also lets the assistant answer a request for changes on its own proposals)", ar: "إرسال مقترحات لتوافق عليها (لا يتغير شيء حتى توافق، ويتيح الرد على طلبات التعديل على مقترحاتها)", group: "business" },
  "bookings:read": { en: "Read services, availability and bookings", ar: "قراءة الخدمات والمواعيد والحجوزات", group: "bookings" },
  "bookings:write": { en: "Manage bookings (cancellations need your approval)", ar: "إدارة الحجوزات (الإلغاء يحتاج موافقتك)", group: "bookings" },
  "memory:read": { en: "Read the business workspace: memory, goals, policies, plans, decisions and reviews", ar: "قراءة مساحة العمل: الذاكرة والأهداف والسياسات والخطط والقرارات والمراجعات", group: "workspace" },
  "memory:write": { en: "Save business memory, propose goals, plans and policies, and update tasks (decisions and policies need your approval)", ar: "حفظ ذاكرة النشاط واقتراح الأهداف والخطط والسياسات وتحديث المهام (القرارات والسياسات تحتاج موافقتك)", group: "workspace" },
}

const HUMAN_ONLY = [
  { en: "Recording, confirming, refunding or reversing payments: AI can only propose; you approve in the Sedra app.", ar: "تسجيل المدفوعات أو تأكيدها أو ردها: المساعد يقترح فقط وأنت توافق في تطبيق سيدرا." },
  { en: "Publishing the website, price changes, deletions and cancellations need your approval.", ar: "نشر الموقع وتغيير الأسعار والحذف والإلغاء تحتاج موافقتك." },
  { en: "Closing VAT periods, recording VAT payments, purchasing payments and bank matching are proposals you approve. Accounting corrections and recovery, team and permissions, and helpdesk settings are never available to AI.", ar: "إقفال فترات ضريبة القيمة المضافة وتسجيل دفعاتها ومدفوعات المشتريات والمطابقة البنكية هي مقترحات توافق عليها أنت. التصحيحات والاسترداد المحاسبي والفريق والصلاحيات وإعدادات خدمة العملاء لا تتاح للمساعد." },
  { en: "Team, credentials, payment gateway settings and business verification are never available to AI.", ar: "الفريق وبيانات الدخول وإعدادات بوابات الدفع وتوثيق النشاط لا تتاح للمساعد." },
]

export const ClientInfo = z.object({
  name: z.string().trim().max(80).optional(),
  client_id: z.string().max(200).optional(),
  redirect_uri: z.string().max(500).optional(),
}).strict()

/**
 * The domain behind a Client ID Metadata Document client: its client_id is an https URL on a domain name, and the
 * gateway only accepts such a client_id after fetching the document from that URL. Anything else (a dynamically
 * registered client's random id, an IP literal, http) has no verified identity.
 */
export function cimdDomain(clientId?: string | null): string | null {
  if (!clientId) return null
  let u: URL
  try { u = new URL(clientId) } catch { return null }
  if (u.protocol !== "https:" || u.username || u.password || u.hash || !/^https:\/\/[^/?#]+\//i.test(clientId)) return null
  const h = u.hostname.toLowerCase()
  if (!h.includes(".") || h.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.endsWith(".")) return null
  return h
}
/**
 * Client ID Metadata Documents shown as verified: EXACT pinned client_id URLs, not whole hosts (a platform host may
 * serve other paths, such as an open redirect, that are not its client's document). Add an entry only from the
 * platform's own published documentation. The gateway keeps the same list (apps/mcp-gateway/src/security.ts).
 */
export type PinnedClient = { platform: string; domain: string; redirect_uris: string[]; loopback?: boolean; /** The gateway also re-fetches and compares the document (it attests only when that passes). */ confirm?: boolean }
export const VERIFIED_CIMD_CLIENTS: Record<string, PinnedClient> = {
  // Claude (claude.ai web, desktop and mobile apps). Fetched from claude.ai over TLS with redirects refused on
  // 2026-11-30: client_id equals its URL and the only redirect is the callback below.
  "https://claude.ai/oauth/mcp-oauth-client-metadata": { platform: "Claude", domain: "claude.ai", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] },
  // Claude Code (CLI). Loopback callbacks on any port (RFC 8252), so only host and path are pinned.
  "https://claude.ai/oauth/claude-code-client-metadata": { platform: "Claude Code", domain: "claude.ai", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"], loopback: true },
  // ChatGPT (OpenAI): stable client_id and stable callback, https://developers.openai.com/apps-sdk/build/auth. The gateway
  // confirms the published document before it attests this client_id. Per-app forms are deliberately not pinned.
  "https://chatgpt.com/oauth/client.json": { platform: "ChatGPT", domain: "chatgpt.com", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"], confirm: true },
}

/**
 * A pinned client is verified only when the redirect of THIS authorization is one the pin allows. The metadata
 * document is fetched from the platform at request time; pinning the redirect too means a changed document can
 * never send tokens somewhere else under the "verified" label.
 */
export function pinnedRedirectMatches(pin: PinnedClient, redirectUri: string | null | undefined): boolean {
  if (!redirectUri) return false
  let u: URL
  try { u = new URL(redirectUri) } catch { return false }
  if (u.username || u.password || u.hash || u.search) return false
  return pin.redirect_uris.some((allowed) => {
    const a = new URL(allowed)
    if (pin.loopback) return u.protocol === "http:" && u.hostname === a.hostname && u.pathname === a.pathname
    return u.href === a.href
  })
}

/** Removes control, format and bidirectional-override characters (U+202E and friends) from a self-declared name. */
// Built from a string: some transpilers mangle U+2028/U+2029 inside regex literals.
const UNSAFE_NAME_CHARS = new RegExp("[\\p{Cc}\\p{Cf}\\u2028\\u2029]", "gu")
export function cleanClientName(name?: string | null): string | null {
  const s = String(name ?? "").normalize("NFKC").replace(UNSAFE_NAME_CHARS, "").replace(/\s+/g, " ").trim()
  return s ? s.slice(0, 80) : null
}

/**
 * Assistant identity for the consent page and the Sedra app. Verified ONLY when (1) the Sedra MCP gateway attests,
 * in a call signed with MCP_GATEWAY_SHARED_SECRET, that it resolved this client_id through its Client ID Metadata
 * Document (`cimdAttested`), and (2) the client_id is a pinned URL (VERIFIED_CIMD_CLIENTS). Then identity is
 * "verified_domain" with verified_domain and verified_platform. Anything else, including a dynamically registered
 * client whose redirect goes to claude.ai or a direct API call naming a pinned URL, is "unverified": its name is
 * self-declared and its redirect host is information, never proof. metadata_host is the URL host of a URL-shaped
 * client_id (information only).
 */
export function describeClient(ci: z.infer<typeof ClientInfo>, o: { cimdAttested?: boolean } = {}) {
  let host: string | null = null
  try { host = ci.redirect_uri ? new URL(ci.redirect_uri).host || null : null } catch {}
  const domain = cimdDomain(ci.client_id)
  const pin = domain && o.cimdAttested ? VERIFIED_CIMD_CLIENTS[ci.client_id!] ?? null : null
  const pinned = pin && pinnedRedirectMatches(pin, ci.redirect_uri) ? pin : null
  const platform = pinned && pinned.domain === domain ? pinned.platform : null
  return {
    name: cleanClientName(ci.name) ?? platform ?? "AI assistant",
    identity: platform ? ("verified_domain" as const) : ("unverified" as const),
    verified_domain: platform ? domain : null,
    verified_platform: platform,
    metadata_host: domain,
    redirect_host: host,
    client_id: ci.client_id ?? null,
  }
}

/**
 * The stable key that groups connections of the SAME assistant: its client_id and redirect host (never a
 * self-declared name). Null without a client_id (connect codes, developer keys): those never group or replace.
 */
export const groupKey = (clientId?: string | null, redirectHost?: string | null) => (clientId ? `${clientId}|${redirectHost ?? ""}` : null)
const groupOf = (cl: any) => groupKey(cl?.scopes?.connected?.client_id ?? null, cl?.scopes?.connected?.redirect_host ?? null)
/**
 * Pending: a consent approval whose OAuth code the assistant has not exchanged yet. It never authenticates
 * (actor.ts) and expires after the code lifetime (10 minutes) plus a margin.
 */
export const PENDING_TTL_MS = 12 * 60_000
export const isPendingConnection = (cl: any) => !!cl?.scopes?.connected?.pending
export const pendingExpired = (cl: any, now = Date.now()) => isPendingConnection(cl) && !(new Date(cl.scopes.connected.pending.expires_at).getTime() > now)

/** What the consent page offers this person: businesses, access levels, permissions, and existing connections. */
export async function authorizationOptions(c: C, actorIn: Actor, ci: z.infer<typeof ClientInfo>, o: { cimdAttested?: boolean } = {}) {
  if (actorIn.type !== "user") throw new FouladError("forbidden", "Only a person can authorize an AI assistant", { reason: "human_only" })
  // ADR 0015: an account that is also a platform administrator is offered exactly its own businesses.
  const actor = merchantContext(actorIn)
  const tenants = c.resolve(TENANT_MODULE)
  const ids = Object.keys(actor.memberships)
  const rows = ids.length ? await tenants.listTenants({ id: ids }, { take: 200, order: { name: "ASC" } }) : []
  const client = describeClient(ci, o)
  const members = await tenants.listTenantMembers({ actor_type: "api_client", tenant_id: rows.map((t: any) => t.id) }, { take: 2000 })
  const apiClients = members.length ? await tenants.listApiClients({ id: members.map((m: any) => m.actor_id), status: "active" }, { take: 2000 }) : []
  let phoneProblem: string | null = null
  try { await assertStaffPhone(c, actor) } catch (e: any) { phoneProblem = e?.details?.reason ?? "phone_verification_required" }
  return {
    client,
    businesses: rows.filter((t: any) => !actor.vendorScopes?.[t.id]).map((t: any) => {
      const owner = hasRole(actor, t.id, "owner")
      // Earlier connections of the SAME client: matched on its stable client_id and redirect host, never on a
      // self-declared name. Without a client_id nothing matches.
      const sameClient = (a: any) => !!client.client_id && a.scopes?.connected?.client_id === client.client_id && (a.scopes?.connected?.redirect_host ?? null) === client.redirect_host
      // Pending approvals (code not exchanged yet) are not connections yet.
      const existing = apiClients.filter((a: any) => members.some((m: any) => m.actor_id === a.id && m.tenant_id === t.id) && a.kind === "ai_assistant" && sameClient(a) && !isPendingConnection(a))
      return {
        tenant_id: t.id, handle: t.handle, name: t.name, role: actor.memberships[t.id], is_test_business: isTestBusiness(t),
        can_authorize: owner && t.status === "active" && !phoneProblem,
        reason: !owner ? "owner_only" : t.status !== "active" ? "business_suspended" : phoneProblem,
        existing_connections: existing
          .map((a: any) => ({ id: a.id, name: a.name, access: a.scopes?.connected?.access ?? null, connected_at: a.scopes?.connected?.at ?? null, authorized_by_me: a.scopes?.connected?.authorized_by === actor.id }))
          .sort((x: any, y: any) => Number(y.authorized_by_me) - Number(x.authorized_by_me) || String(y.connected_at ?? "").localeCompare(String(x.connected_at ?? ""))),
      }
    }),
    // `areas` and each scope's `covers` (additive, 2026-12-25): what the level can actually do, per area, computed from the
    // same rules as the MCP tool list, so the consent page never claims more or less than the tools it grants.
    access_levels: (Object.keys(ACCESS) as Access[]).map((k) => {
      const cov = consentCoverage(presetScopes(k), ACCESS[k].role)
      return {
        key: k, label: ACCESS[k].label, role: ACCESS[k].role, default: k === "read_only",
        scopes: presetScopes(k).map((s) => ({ scope: s, ...SCOPE_INFO[s], covers: cov.byScope[s] ?? [] })),
        areas: cov.areas, tools: cov.tools,
      }
    }),
    human_only: HUMAN_ONLY,
    expiry_days: { default: 90, min: 1, max: 365 },
  }
}

export const AuthorizeBody = z.object({
  tenant: z.string().min(2).max(80),
  access: z.enum(["read_only", "assistant"]),
  scopes: z.array(z.enum(GRANTABLE_SCOPES as [Scope, ...Scope[]])).max(GRANTABLE_SCOPES.length).optional().describe("Subset of the access level's scopes. Omitted: all of them, except with intersect_scopes (consent pages), where it is required. An empty list is refused (no_scopes)"),
  expires_in_days: z.number().int().min(1).max(365).default(90),
  client: ClientInfo,
  intersect_scopes: z.boolean().optional().describe("Keep only the listed permissions that belong to the access level (consent pages); otherwise extra permissions are an error"),
  replace_connection_id: z.string().max(64).optional().describe("Disconnect this earlier connection of the same assistant after approving"),
  connection_mode: z.enum(["replace", "add"]).optional().describe("replace: the person's earlier connections of this same assistant (same client_id and redirect host) in this business are disconnected when the new one becomes active. add (also when omitted, as before; the Sedra MCP gateway always sends it, with replace as the consent page's default): keep them"),
  idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/).optional().describe("One authorization request = one connection: a repeat with the same key returns the same connection (new credential while it is still pending) and never creates a second one"),
  activate_on_exchange: z.boolean().optional().describe("Create the connection as pending: it cannot authenticate until POST /sedra/agent/connect/activate (the MCP gateway's token endpoint, when the assistant exchanges the OAuth code); never activated, it expires after PENDING_TTL_MS"),
}).strict()

/**
 * Approve: creates the AI connection for ONE business and returns its credential to the MCP gateway, which keeps it
 * inside the encrypted OAuth grant (the person never sees it). Owner only, people only, audited, notified.
 */
export async function authorizeAssistant(c: C, actorIn: Actor, b: z.infer<typeof AuthorizeBody>, o: { cimdAttested?: boolean } = {}) {
  if (actorIn.type !== "user") throw new FouladError("forbidden", "Only a person can authorize an AI assistant", { reason: "human_only" })
  // ADR 0015: only an owner by membership can connect an assistant; platform administration grants nothing here.
  const actor = merchantContext(actorIn)
  const { tenantFor } = require("./tenant-access")
  const t = await tenantFor(c, actor, b.tenant, "owner")
  if (t.status !== "active") throw new FouladError("conflict", "This business is not active", { reason: "business_suspended" })
  await require("./business-modules").assertFeature(c, t.id, "ai_integrations", "External AI and integrations are not included in this business's plan")
  const allowed = presetScopes(b.access)
  // A consent page always sends the permissions the person kept ticked: none (missing or empty) is refused, never
  // widened to the whole access level. An explicitly empty list is refused for every caller. Only a direct API call
  // without intersect_scopes that omits the list gets the access level's default.
  if ((b.intersect_scopes && !b.scopes) || (b.scopes && !b.scopes.length)) throw new FouladError("invalid_input", "Choose at least one permission", { reason: "no_scopes" })
  let scopes = (b.scopes ?? [...allowed]).filter((s, i, a) => a.indexOf(s) === i)
  if (b.intersect_scopes) scopes = scopes.filter((s) => allowed.includes(s))
  if (!scopes.length) throw new FouladError("invalid_input", "Choose at least one permission", { reason: "no_scopes" })
  const extra = scopes.filter((s) => !allowed.includes(s))
  if (extra.length) throw new FouladError("invalid_input", "These permissions are not part of the chosen access level", { reason: "scope_not_allowed", scopes: extra })
  const client = describeClient(b.client, o)
  const group = groupKey(client.client_id, client.redirect_host)
  const svc = c.resolve(TENANT_MODULE)
  const pendingMode = !!b.activate_on_exchange
  const tenantInfo = { id: t.id, handle: t.handle, name: t.name }

  // What the person chose; a repeat with the same key must have made the same choices to get the same connection.
  const choice = hashSecret(JSON.stringify({ tenant: t.id, access: b.access, scopes: [...scopes].sort(), days: b.expires_in_days, mode: b.connection_mode ?? "add", replace: b.replace_connection_id ?? null }))
  // The same authorization request again (a retry after a lost answer): the same connection, never a second one.
  if (b.idempotency_key) {
    const prior = (await sameKey(c, t.id, b.idempotency_key))[0]
    if (prior && isPendingConnection(prior) && !pendingExpired(prior) && prior.scopes.connected.pending.choice !== choice && prior.scopes.connected.authorized_by === actor.id) {
      // Different choices (access, permissions, expiry, replace): the unused pending connection is withdrawn and a new
      // one is created with the new choices. It never authenticated, so nothing is lost.
      await svc.updateApiClients({ id: prior.id, status: "revoked" })
      await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: actor.id, tenant_id: t.id, capability: "ai.connections.revoke", action_class: "sensitive", status: "success", channel: "oauth", input_redacted: { id: prior.id, reason: "choices_changed_before_use" }, result_summary: { status: "revoked" }, duration_ms: 0 }).catch(() => undefined)
    } else if (prior) return repeatAuthorization(c, actor, prior, tenantInfo)
  }

  const r = await issueApiClient(c, actor, { name: client.name, kind: "ai_assistant", preset: "custom", scopes: scopes as any, tenants: [{ tenant: t.id, role: ACCESS[b.access].role as any }], expires_in_days: b.expires_in_days })
  const [cl] = await svc.listApiClients({ id: r.api_client.id }, { take: 1 })
  // Replace: the person's own earlier, active connections of this same assistant in this business.
  const mode = b.connection_mode ?? "add"
  const replaces = new Set<string>(b.replace_connection_id && b.replace_connection_id !== cl.id ? [b.replace_connection_id] : [])
  if (mode === "replace" && group) {
    const { clients } = await apiClientsOfTenants(c, [t.id], { kind: "ai_assistant", status: "active" })
    for (const x of clients) if (x.id !== cl.id && !isPendingConnection(x) && x.scopes?.connected?.authorized_by === actor.id && groupOf(x) === group) replaces.add(x.id)
  }
  const pending = pendingMode ? { expires_at: new Date(Date.now() + PENDING_TTL_MS).toISOString(), replaces: [...replaces], choice } : null
  const connected = { at: new Date().toISOString(), client: client.name, access: b.access, method: "oauth_login", authorized_by: actor.id, client_id: client.client_id, redirect_host: client.redirect_host, identity: client.identity, verified_domain: client.verified_domain, verified_platform: client.verified_platform, metadata_host: client.metadata_host, ...(b.idempotency_key ? { idempotency_key: b.idempotency_key } : {}), ...(pending ? { pending } : {}) }
  await svc.updateApiClients({ id: cl.id, scopes: { ...(cl.scopes ?? {}), connected } })
  // Two concurrent requests with the same key: the older connection wins; this one is withdrawn (never two).
  if (b.idempotency_key) {
    const same = await sameKey(c, t.id, b.idempotency_key)
    if (same.length > 1 && same[0].id !== cl.id) {
      await svc.updateApiClients({ id: cl.id, status: "revoked" })
      return repeatAuthorization(c, actor, same[0], tenantInfo)
    }
  }
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: actor.id, tenant_id: t.id, capability: "ai.connections.authorize", action_class: "sensitive", status: "success", channel: "oauth", input_redacted: { access: b.access, scopes, client: client.name, redirect_host: client.redirect_host, mode, pending: !!pending }, result_summary: { api_client_id: cl.id, ...(replaces.size ? { replaces: [...replaces] } : {}) }, duration_ms: 0 }).catch(() => undefined)
  // Pending: the owners are told, and earlier connections replaced, only when the assistant actually connects.
  if (!pending) await connectedNow(c, actor, t, cl.id, client.name, b.access, [...replaces])
  return { token: r.token, connection: { id: cl.id, name: client.name, access: b.access, scopes, role: ACCESS[b.access].role, expires_at: r.api_client.expires_at, status: pending ? ("pending" as const) : ("active" as const), group_key: group, tenant: tenantInfo } }
}

/** Live connections of this business created for the authorization request with this key, oldest first. */
async function sameKey(c: C, tenantId: string, key: string) {
  const { clients } = await apiClientsOfTenants(c, [tenantId], { kind: "ai_assistant", status: "active" })
  return clients.filter((x: any) => x.scopes?.connected?.idempotency_key === key)
    .sort((a: any, b: any) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) || String(a.id).localeCompare(String(b.id)))
}

/**
 * A repeat of an authorization request that already created a connection. Still pending: the same connection with a
 * NEW credential (the earlier one stops working; only the latest answer can be in the OAuth grant). Already active,
 * revoked or expired: refused (its credential was handed out once and is never shown again).
 */
async function repeatAuthorization(c: C, actor: Actor, cl: any, tenant: { id: string; handle: string; name: string }) {
  const connected = cl.scopes?.connected ?? {}
  if (connected.authorized_by !== actor.id) throw new FouladError("conflict", "This authorization belongs to someone else", { reason: "already_authorized" })
  if (cl.status !== "active" || !isPendingConnection(cl) || pendingExpired(cl)) throw new FouladError("conflict", "This authorization was already completed. Start the connection again from your AI assistant.", { reason: "already_authorized" })
  const secret = generateSecret("ai")
  await c.resolve(TENANT_MODULE).updateApiClients({ id: cl.id, key_prefix: secret.prefix, key_hash: secret.hash })
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: actor.id, tenant_id: tenant.id, capability: "ai.connections.authorize", action_class: "sensitive", status: "success", channel: "oauth", input_redacted: { repeat: true }, result_summary: { api_client_id: cl.id, same_connection: true }, duration_ms: 0 }).catch(() => undefined)
  const access = connected.access as Access
  return { token: secret.token, connection: { id: cl.id, name: cl.name, access, scopes: cl.scopes?.scopes ?? [], role: ACCESS[access]?.role, expires_at: cl.expires_at, status: "pending" as const, group_key: groupOf(cl), tenant } }
}

/** The new connection is in use: owners are notified, and the connections it replaces are disconnected (audited). */
async function connectedNow(c: C, actor: Actor, t: { id: string; name: string }, id: string, clientName: string, access: Access, replaces: string[]) {
  const svc = c.resolve(TENANT_MODULE)
  const owners = await svc.listTenantMembers({ tenant_id: t.id, actor_type: "user", role: "owner" }, { take: 20 })
  await notifyUsers(c, owners.map((o: any) => o.actor_id), {
    title: "AI assistant connected", body: `${clientName} can now help with ${t.name} (${access === "read_only" ? "read only" : "assistant"}). You can change or disconnect it any time.`,
    data: { type: "ai_connection", tenant_id: t.id, connection_id: id, deep_link: `sedra://business/${t.id}/ai`, route: "business.ai" },
  }).catch(() => undefined)
  for (const old of replaces) {
    if (old === id) continue
    // Replace: the earlier connection is found by its seat in this business (MCP-S-03), revoked and audited. A
    // failure never undoes the approval just given; it is audited as failed so the owner can disconnect it.
    const { revokeConnection } = require("./ai-connections")
    const outcome: { status: string; error?: string } = await revokeConnection(c, actor, t.id, old)
      .then(() => ({ status: "revoked" }), (e: any) => ({ status: "failed", error: `${e?.code ?? "internal"}: ${e?.message ?? e}` }))
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: actor.id, tenant_id: t.id, capability: "ai.connections.revoke", action_class: "sensitive", status: outcome.status === "revoked" ? "success" : "failed", channel: "oauth", input_redacted: { id: old, reason: "replaced", replaced_by: id }, result_summary: { status: outcome.status }, ...(outcome.error ? { error: outcome.error } : {}), duration_ms: 0 }).catch(() => undefined)
  }
}

/**
 * POST /sedra/agent/connect/activate: the MCP gateway's token endpoint, when the assistant exchanges the OAuth code,
 * presents the pending credential. Only then does the connection work; the person must still own the business.
 * Idempotent for an already active connection. A pending connection past its deadline is disconnected (audited).
 */
export async function activateConnection(c: C, authorization?: string) {
  const parsed = parseToken(authorization?.replace(/^Bearer\s+/i, ""))
  if (!parsed || !/^(fos|sdr)_ai_/.test(parsed.prefix)) throw new FouladError("unauthenticated", "Missing or malformed Sedra API credential")
  const svc = c.resolve(TENANT_MODULE)
  const [cl] = await svc.listApiClients({ key_prefix: parsed.prefix }, { take: 1 })
  if (!cl || !safeEqualHex(hashSecret(parsed.secret), cl.key_hash) || cl.kind !== "ai_assistant") throw new FouladError("unauthenticated", "Invalid Sedra API credential")
  if (cl.status !== "active") throw new FouladError("conflict", "This connection was disconnected", { reason: "revoked" })
  const connected = cl.scopes?.connected ?? {}
  if (!isPendingConnection(cl)) return { id: cl.id, status: "active" as const }
  const [seat] = await svc.listTenantMembers({ actor_type: "api_client", actor_id: cl.id }, { take: 1 })
  const tenantId = seat?.tenant_id
  const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
  const { membershipsOf } = require("./actor")
  const person: Actor = merchantContext({ type: "user", id: connected.authorized_by, scopes: ["*"] as any, platformAdmin: false, ...(connected.authorized_by ? await membershipsOf(c, "user", connected.authorized_by) : { memberships: {} }) } as any)
  const stillOwner = !!tenantId && hasRole(person, tenantId, "owner")
  if (pendingExpired(cl) || !stillOwner) {
    await svc.updateApiClients({ id: cl.id, status: "revoked" })
    await gov.createAuditLogs({ actor_type: "system", actor_id: "sedra", tenant_id: tenantId ?? null, capability: "ai.connections.pending_expired", action_class: "sensitive", status: "success", channel: "oauth", input_redacted: { id: cl.id, reason: stillOwner ? "not_exchanged_in_time" : "authorizer_not_owner" }, result_summary: { status: "revoked" }, duration_ms: 0 }).catch(() => undefined)
    throw new FouladError("conflict", "This connection request expired. Connect again from your AI assistant.", { reason: "pending_expired" })
  }
  const replaces: string[] = Array.isArray(connected.pending?.replaces) ? connected.pending.replaces : []
  // Compare-and-set pending -> active: of two concurrent exchanges only one activates (notifies, replaces); the other
  // finds it already active and is a no-op.
  if (!(await claimActivation(c, cl.id, cl.key_hash))) {
    // Lost the compare-and-set: active only if another exchange activated it with THIS credential. Revoked, expired
    // or rotated at the same moment: refused, so the gateway never issues tokens backed by a dead credential.
    const [now] = await svc.listApiClients({ id: cl.id }, { take: 1 })
    if (now?.status === "active" && now.key_hash === cl.key_hash && !isPendingConnection(now)) return { id: cl.id, status: "active" as const }
    throw new FouladError("conflict", "This connection was disconnected", { reason: "revoked" })
  }
  await gov.createAuditLogs({ actor_type: "user", actor_id: person.id, tenant_id: tenantId, capability: "ai.connections.activate", action_class: "sensitive", status: "success", channel: "oauth", input_redacted: { id: cl.id }, result_summary: { status: "active", ...(replaces.length ? { replaces } : {}) }, duration_ms: 0 }).catch(() => undefined)
  const [t] = await svc.listTenants({ id: tenantId }, { take: 1 })
  await connectedNow(c, person, { id: tenantId, name: t?.name ?? "your business" }, cl.id, connected.client ?? cl.name, connected.access, replaces)
  return { id: cl.id, status: "active" as const }
}

/**
 * Atomically turns this pending connection active (pending: null, activated_at), only if it is still pending, active
 * and still has this credential. True for the one caller that made the change.
 */
async function claimActivation(c: C, id: string, keyHash: string) {
  const { ContainerRegistrationKeys } = require("@medusajs/framework/utils")
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `update foulad_api_client set scopes = jsonb_set(jsonb_set(scopes, '{connected,pending}', 'null'::jsonb), '{connected,activated_at}', to_jsonb(?::text)), updated_at = now()
     where id = ? and key_hash = ? and status = 'active' and deleted_at is null and scopes->'connected'->>'pending' is not null returning id`,
    [new Date().toISOString(), id, keyHash])
  return (rows ?? []).length === 1
}

/**
 * The MCP gateway lost the OAuth grant that held this connection's credential (the library revoked it: a replayed
 * authorization code, a client revoking its refresh token). Nobody can use the credential any more, so the connection
 * is disconnected rather than left active and orphaned. Called only with the gateway's signature
 * (POST /sedra/agent/connect/release); only AI connections created through the gateway (OAuth consent or connect
 * code) are affected. Idempotent.
 */
export async function releaseConnection(c: C, id: string) {
  const svc = c.resolve(TENANT_MODULE)
  const [cl] = await svc.listApiClients({ id, kind: "ai_assistant" }, { take: 1 })
  const method = cl?.scopes?.connected?.method
  if (!cl || !["oauth_login", "connect_code"].includes(method)) throw new FouladError("not_found", "Connection not found")
  if (cl.status === "revoked") return { id, status: "revoked" as const }
  await svc.updateApiClients({ id, status: "revoked" })
  const [seat] = await svc.listTenantMembers({ actor_type: "api_client", actor_id: id }, { take: 1 })
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: "sedra-mcp-gateway", tenant_id: seat?.tenant_id ?? null, capability: "ai.connections.revoke", action_class: "sensitive", status: "success", channel: "oauth", input_redacted: { id, reason: "oauth_grant_revoked" }, result_summary: { status: "revoked" }, duration_ms: 0 }).catch(() => undefined)
  return { id, status: "revoked" as const }
}

/**
 * Disconnects pending connections whose code was never exchanged (the browser stopped, the assistant failed):
 * no orphaned credential stays active. Audited per connection. Run by the jobs/expire-pending-ai-connections job.
 */
export async function expirePendingConnections(c: C, now = Date.now()) {
  const { ContainerRegistrationKeys } = require("@medusajs/framework/utils")
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select id from foulad_api_client where deleted_at is null and status = 'active' and kind = 'ai_assistant' and scopes->'connected'->>'pending' is not null order by created_at asc limit 500`)
  const svc = c.resolve(TENANT_MODULE)
  const ids = (rows ?? []).map((r: any) => r.id)
  const clients = ids.length ? await svc.listApiClients({ id: ids }, { take: 500 }) : []
  const expired = clients.filter((x: any) => x.status === "active" && pendingExpired(x, now))
  for (const x of expired) {
    await svc.updateApiClients({ id: x.id, status: "revoked" })
    const [seat] = await svc.listTenantMembers({ actor_type: "api_client", actor_id: x.id }, { take: 1 })
    await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "system", actor_id: "sedra", tenant_id: seat?.tenant_id ?? null, capability: "ai.connections.pending_expired", action_class: "sensitive", status: "success", channel: "system", input_redacted: { id: x.id, reason: "not_exchanged_in_time", authorized_by: x.scopes?.connected?.authorized_by ?? null }, result_summary: { status: "revoked" }, duration_ms: 0 }).catch(() => undefined)
  }
  return { expired: expired.length }
}

/** Change a connection's access level or permissions (owner). Takes effect on the assistant's next call. */
export async function updateConnection(c: C, actorIn: Actor, tenantId: string, id: string, b: { access?: Access; scopes?: Scope[]; name?: string }) {
  if (actorIn.type !== "user") throw new FouladError("forbidden", "Only a person can change an AI connection", { reason: "human_only" })
  const actor = merchantOnlyActor(actorIn) // ADR 0015: widening a connection is an owner's decision, by membership

  const svc = c.resolve(TENANT_MODULE)
  const [m] = await svc.listTenantMembers({ actor_type: "api_client", actor_id: id, tenant_id: tenantId }, { take: 1 })
  const [cl] = m ? await svc.listApiClients({ id, kind: "ai_assistant" }, { take: 1 }) : []
  if (!cl || !hasRole(actor, tenantId, "owner")) throw new FouladError("not_found", "Connection not found")
  if (cl.status === "revoked") throw new FouladError("conflict", "This connection was disconnected", { reason: "revoked" })
  const access: Access = b.access ?? cl.scopes?.connected?.access ?? (m.role === "viewer" ? "read_only" : "assistant")
  const allowed = presetScopes(access)
  const scopes = b.scopes ?? (b.access ? [...allowed] : (cl.scopes?.scopes ?? []).filter((s: Scope) => allowed.includes(s)))
  const extra = scopes.filter((s) => !allowed.includes(s))
  if (extra.length || !scopes.length) throw new FouladError("invalid_input", "Choose permissions within the access level", { reason: "scope_not_allowed", scopes: extra })
  await svc.updateApiClients({ id, ...(b.name ? { name: b.name.slice(0, 100) } : {}), scopes: { ...(cl.scopes ?? {}), scopes, connected: { ...(cl.scopes?.connected ?? {}), access } } })
  if (ACCESS[access].role !== m.role) await svc.updateTenantMembers({ id: m.id, role: ACCESS[access].role })
  await c.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({ actor_type: "user", actor_id: actor.id, tenant_id: tenantId, capability: "ai.connections.update", action_class: "sensitive", status: "success", channel: "app", input_redacted: { id, access, scopes }, result_summary: null, duration_ms: 0 }).catch(() => undefined)
  return { id, access, role: ACCESS[access].role, scopes }
}

export const PERMISSION_CATALOG = () => ({ scopes: offeredScopes(ALL_SCOPES).map((s) => ({ scope: s, ...SCOPE_INFO[s] })), access_levels: (Object.keys(ACCESS) as Access[]).map((k) => ({ key: k, label: ACCESS[k].label, role: ACCESS[k].role, scopes: presetScopes(k) })), human_only: HUMAN_ONLY })
