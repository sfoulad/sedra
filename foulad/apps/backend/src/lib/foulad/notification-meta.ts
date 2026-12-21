import { SPECIALISTS, specialistForNotification, type SpecialistKey } from "./office"
import { identityOf, officeSettingsOf, SPECIALIST_DEFAULTS, type Localized } from "./specialist-identity"

/**
 * Grouped notifications (CORE-105, Sedra-Apple Build 14 APL-181): prominence, grouping keys and deep-link targets for
 * every notification. Derived centrally from `data.type` here, so every caller of notifyUsers gets them; a caller may
 * override severity and requires_action. Contract: docs/notifications.md.
 */

export const SEVERITIES = ["info", "warning", "critical"] as const
export type Severity = (typeof SEVERITIES)[number]
export type Target = { kind: string; id: string | null }
export type Sender = {
  /** Specialist key, or "general" for Sedra's own notifications. */
  key: SpecialistKey | "general"
  /** The business's personal name for the specialist (or the English default); "Sedra" for general. */
  display_name: string
  role: Localized
  /** Default look of the specialist ("look:v1:…"); null for general. */
  avatar_ref: string | null
  name: Localized
  specialist_id: string | null
}

const GENERAL_SENDER: Sender = { key: "general", display_name: "Sedra", role: { en: "Sedra", ar: "سيدرا" }, avatar_ref: null, name: { en: "Sedra", ar: "سيدرا" }, specialist_id: null }

const str = (v: unknown) => (typeof v === "string" && v ? v : null)

/** Every notification type Core sends and where it opens. `id` is read from the named data field (null if absent). */
export const TARGETS: Record<string, { kind: string; id: string | null }> = {
  approval: { kind: "approval", id: "approval_id" },
  order: { kind: "order", id: "order_id" },
  booking: { kind: "booking", id: "booking_id" },
  application: { kind: "application", id: "application_id" },
  // The applicant's own decision (P0 2026-12-05): personal, not the platform reviewers' "application".
  application_decision: { kind: "application", id: "application_id" },
  business_review: { kind: "business_review", id: "review_id" },
  onboarding: { kind: "business_setup", id: "tenant_id" },
  api_client_consent: { kind: "api_client_request", id: "api_client_id" },
  ai_connection: { kind: "ai_connections", id: "tenant_id" },
  business_verification: { kind: "business_verification", id: "tenant_id" },
  verification_review: { kind: "admin_verification", id: "tenant_id" },
  account_security: { kind: "account_security", id: null },
  platform_alert: { kind: "platform_alert", id: "alert" },
  qa_monitoring: { kind: "qa_monitoring", id: null },
  website_schedule: { kind: "website", id: "tenant_id" },
  // The merchant must complete a detail (or retry) for accounting setup: opens the accounting setup screen (accounting.setup_status).
  accounting_setup: { kind: "accounting_setup", id: "tenant_id" },
  // Website taken offline or brought back (website.unpublish / website.republish).
  website_status: { kind: "website", id: "tenant_id" },
  // Commerce Calendar and campaigns (D5; campaign_opportunity is sent from D6).
  campaign: { kind: "campaign", id: "campaign_id" },
  campaign_opportunity: { kind: "campaign_opportunity", id: "opportunity_id" },
  // A shopper's cancellation or return request (sender: sales for cancel, support for return).
  customer_request: { kind: "customer_request", id: "request_id" },
  // Helpdesk (docs/contracts/helpdesk.md): a support conversation, for the business (conversation) and Sedra administration (helpdesk_admin).
  conversation: { kind: "conversation", id: "conversation_id" },
  helpdesk_admin: { kind: "conversation", id: "conversation_id" },
  general: { kind: "inbox", id: null },
}

export function targetOf(data: Record<string, any> | null | undefined): Target {
  const t = TARGETS[String(data?.type ?? "general")] ?? TARGETS.general
  return { kind: t.kind, id: t.id ? str(data?.[t.id]) : null }
}

/** Which pending decision a notification asks for (null when it asks for none). Used to clear requires_action. */
export function actionRefOf(data: Record<string, any> | null | undefined): string | null {
  const type = data?.type
  if (type === "approval") return data?.approval_id ? `approval:${data.approval_id}` : null
  if (type === "api_client_consent") return data?.api_client_id && data?.tenant_id ? `api_client_consent:${data.api_client_id}:${data.tenant_id}` : null
  if (type === "verification_review") return data?.tenant_id ? `verification_review:${data.tenant_id}` : null
  if (type === "business_verification" && data?.status === "info_required") return data?.tenant_id ? `business_verification:${data.tenant_id}` : null
  if (type === "application" && data?.event === "created") return data?.application_id ? `application:${data.application_id}` : null
  // A failed campaign asks for a decision (retry or cancel); it clears when a person retries, edits or cancels it.
  if (type === "campaign" && data?.status === "failed") return data?.campaign_id ? `campaign:${data.campaign_id}` : null
  // A campaign opportunity (D6) asks the merchant to convert or dismiss it; its day-before reminder for a converted
  // but unscheduled campaign asks to schedule (or cancel) that campaign.
  if (type === "campaign_opportunity") return data?.campaign_id ? `campaign_schedule:${data.campaign_id}` : data?.opportunity_id ? `campaign_opportunity:${data.opportunity_id}` : null
  // Accounting setup needs the merchant (waiting_for_details or failed): one item per state transition, cleared when the state moves on (erp/notice.ts).
  if (type === "accounting_setup") return data?.tenant_id && data?.notice_ref ? `accounting_setup:${data.tenant_id}:${data.notice_ref}` : null
  // A shopper's request waits for a person: it clears when someone reviews or decides it (customer-requests.ts).
  if (type === "customer_request") return data?.request_id ? `customer_request:${data.request_id}` : null
  return null
}

/**
 * Prominence by type: approvals and pending decisions require action; security alerts, platform alerts and a
 * suspended or revoked verification are critical; a licence expiring soon (and other verification setbacks) is a
 * warning; everything else is info.
 */
export function prominenceOf(data: Record<string, any> | null | undefined): { severity: Severity; requires_action: boolean } {
  const type = data?.type
  const status = data?.status
  let severity: Severity = "info"
  if (type === "account_security" || type === "platform_alert") severity = "critical"
  else if (type === "business_verification" && (status === "suspended" || status === "revoked")) severity = "critical"
  else if (type === "business_verification" && ["expiring_soon", "expired", "rejected", "info_required"].includes(status)) severity = "warning"
  else if (type === "qa_monitoring") severity = "warning"
  else if (type === "campaign" && status === "failed") severity = "critical"
  else if (type === "campaign" && status === "reverted_to_draft") severity = "warning"
  else if (type === "campaign_opportunity" && status === "reminder") severity = "warning"
  return { severity, requires_action: actionRefOf(data) !== null }
}

/** APNs thread identifier: `<tenant_id or "account">.<specialist key or "general">`. */
export const threadIdOf = (tenantId: string | null | undefined, specialist: string | null | undefined) => `${tenantId || "account"}.${specialist || "general"}`

/** The sender object from the specialist registry (personal name from the business's office settings when known). */
export function senderFrom(key: string | null | undefined, tenantId: string | null | undefined, office?: any): Sender {
  const d = SPECIALIST_DEFAULTS.find((x) => x.key === key)
  if (!d) return { ...GENERAL_SENDER }
  if (!tenantId) return { key: d.key, display_name: d.default_name.en, role: d.role, avatar_ref: d.default_appearance, name: d.default_name, specialist_id: null }
  const id = identityOf(tenantId, d, office ?? {}, "en")
  return { key: d.key, display_name: id.display_name ?? d.default_name.en, role: d.role, avatar_ref: d.default_appearance, name: { en: id.name.en, ar: id.name.ar }, specialist_id: id.specialist_id }
}

/** Reads the business's personalisation (best-effort; defaults on any failure). */
export async function senderOf(container: any, key: string | null | undefined, tenantId: string | null | undefined): Promise<Sender> {
  if (!key || !tenantId || !SPECIALISTS.some((s) => s.key === key)) return senderFrom(key, null)
  const office = await officeSettingsOf(container, tenantId).then((r) => r.office, () => ({}))
  return senderFrom(key, tenantId, office)
}

export type NotificationInput = {
  title: string
  body: string
  data?: Record<string, any>
  severity?: Severity
  requires_action?: boolean
}

/**
 * Normalises a notification before it is stored and pushed: data.specialist (where known), data.sender, data.target,
 * tenant_id, severity, requires_action and the internal action reference. A flat `data.display_name` is never sent
 * (Build 13 reads it as the sender): it is removed.
 */
export async function enrich(container: any, n: NotificationInput) {
  const { display_name: _flat, sender: _s, ...rest } = (n.data ?? {}) as Record<string, any>
  const data: Record<string, any> = { type: "general", ...rest }
  if (!data.specialist) {
    const sp = specialistForNotification(data)
    if (sp) data.specialist = sp
  }
  const tenantId = str(data.tenant_id)
  const specialist = str(data.specialist)
  data.sender = await senderOf(container, specialist, tenantId)
  if (!data.target) data.target = targetOf(data)
  const derived = prominenceOf(data)
  const severity: Severity = n.severity && (SEVERITIES as readonly string[]).includes(n.severity) ? n.severity : derived.severity
  const requires_action = typeof n.requires_action === "boolean" ? n.requires_action : derived.requires_action
  return {
    title: n.title, body: n.body, data, tenant_id: tenantId, specialist: SPECIALISTS.some((s) => s.key === specialist) ? specialist : null,
    severity, requires_action, action_ref: requires_action ? actionRefOf(data) : null,
    thread_id: threadIdOf(tenantId, specialist),
  }
}

/** APNs rejects payloads over 4 KB; we stay under this budget (bytes of the JSON body). */
export const APNS_BUDGET = 3800
const bytes = (o: unknown) => Buffer.byteLength(JSON.stringify(o), "utf8")
/** Shortens to at most `max` code points (never splits a surrogate pair), with an ellipsis. */
const cut = (s: string, max: number) => { const cp = Array.from(s); return cp.length <= max ? s : cp.slice(0, Math.max(0, max - 1)).join("") + "…" }

/**
 * The APNs payload: alert, thread-id, the data fields, and the grouping and prominence fields. Kept under APNS_BUDGET:
 * first the optional sender.role and sender.name are dropped, then the body and finally the title are shortened.
 * The inbox entry always keeps the full text.
 */
export function apnsPayload(e: Awaited<ReturnType<typeof enrich>>) {
  const build = (title: string, body: string, data: Record<string, any>) => ({
    aps: { alert: { title, body }, sound: "default", "thread-id": e.thread_id },
    ...data,
    tenant_id: e.tenant_id,
    severity: e.severity,
    requires_action: e.requires_action,
  })
  let data = e.data
  let title = e.title
  let body = e.body
  let p = build(title, body, data)
  if (bytes(p) <= APNS_BUDGET) return p
  if (data.sender && typeof data.sender === "object") {
    const { role: _r, name: _n, ...sender } = data.sender
    data = { ...data, sender }
    p = build(title, body, data)
    if (bytes(p) <= APNS_BUDGET) return p
  }
  // Shorten the body, then the title, until it fits (binary search on code points).
  for (const field of ["body", "title"] as const) {
    const full = field === "body" ? body : title
    let lo = 0, hi = Array.from(full).length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      const t = field === "body" ? build(title, cut(full, mid), data) : build(cut(full, mid), body, data)
      if (bytes(t) <= APNS_BUDGET) lo = mid
      else hi = mid - 1
    }
    if (field === "body") body = cut(full, lo)
    else title = cut(full, lo)
    p = build(title, body, data)
    if (bytes(p) <= APNS_BUDGET) return p
  }
  return p
}

/**
 * The underlying decision was made (approved, rejected, expired, answered): clears requires_action on every related
 * notification and stamps action_resolved_at. Best-effort: never fails the decision itself.
 */
export async function resolveNotificationActions(container: any, refs: string[]) {
  const list = [...new Set(refs.filter(Boolean))]
  if (!list.length) return 0
  try {
    const { APP_ACCESS_MODULE } = require("../../modules/app-access")
    const access = container.resolve(APP_ACCESS_MODULE)
    const rows = await access.listAppNotifications({ action_ref: list, action_resolved_at: null }, { take: 5000, select: ["id"] })
    if (!rows.length) return 0
    const now = new Date()
    await access.updateAppNotifications(rows.map((r: any) => ({ id: r.id, requires_action: false, action_resolved_at: now })))
    return rows.length
  } catch (e: any) {
    try { container.resolve("logger")?.warn?.(`[sedra] clearing notification actions failed: ${e?.message ?? e}`) } catch {}
    return 0
  }
}

/**
 * Inverse of resolveNotificationActions for an approval released back to pending (nothing ran): the same
 * notifications require action again. Best-effort: never fails the caller.
 */
export async function reopenNotificationActions(container: any, refs: string[]) {
  const list = [...new Set(refs.filter(Boolean))]
  if (!list.length) return 0
  try {
    const { APP_ACCESS_MODULE } = require("../../modules/app-access")
    const access = container.resolve(APP_ACCESS_MODULE)
    const rows = await access.listAppNotifications({ action_ref: list, requires_action: false }, { take: 5000, select: ["id", "action_resolved_at"] })
    const resolvedRows = rows.filter((r: any) => r.action_resolved_at)
    if (!resolvedRows.length) return 0
    await access.updateAppNotifications(resolvedRows.map((r: any) => ({ id: r.id, requires_action: true, action_resolved_at: null })))
    return resolvedRows.length
  } catch (e: any) {
    try { container.resolve("logger")?.warn?.(`[sedra] reopening notification actions failed: ${e?.message ?? e}`) } catch {}
    return 0
  }
}
