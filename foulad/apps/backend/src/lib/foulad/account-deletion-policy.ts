import crypto from "crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { listAllRows } from "./api-clients"
import { markedAmong } from "./account-deleted"

/**
 * What account deletion erases, what it keeps and why, and what happens to credentials. ONE source for the preview endpoint
 * (GET /sedra/app/me/delete-preview), the App Review note and docs/account-deletion.md (a unit test ties the keys to the docs table), so
 * the app never hard-codes claims. Texts never claim that "all personal data" is removed.
 */
type Text = { key: string; en: string; ar: string }

/** Neutral label that replaces a human-readable name copy once the opaque id is all that is kept. */
export const FORMER_MEMBER_LABEL = "Former team member"

export const ERASED_RECORDS: Text[] = [
  { key: "profile", en: "Your name, email, phone number, profile photo, language and notification settings.", ar: "اسمك وبريدك الإلكتروني ورقم هاتفك وصورة ملفك ولغتك وإعدادات الإشعارات." },
  { key: "sign_in", en: "Your sign-in methods and every signed-in device and session.", ar: "طرق تسجيل الدخول وجميع الأجهزة والجلسات المسجلة." },
  { key: "devices_notifications", en: "Your push notification tokens, inbox notifications, chosen username and phone verification.", ar: "رموز الإشعارات وإشعارات صندوق الوارد واسم المستخدم المختار وتوثيق الهاتف." },
  { key: "team_access", en: "Your team memberships and the AI assistant connections you personally authorised.", ar: "عضويتك في الفرق وروابط مساعدات الذكاء الاصطناعي التي أذنت بها شخصيا." },
  { key: "name_copies", en: "Copies of your name kept on expense records, helpdesk messages and your own booking staff profile, including its title and specialties (replaced by a neutral label), and the file names of helpdesk attachments you uploaded.", ar: "نسخ اسمك في سجلات المصروفات ورسائل المساعدة وملفك كموظف حجوزات بما في ذلك المسمى والتخصصات (تستبدل بتسمية محايدة)، وأسماء ملفات مرفقات المساعدة التي رفعتها." },
  { key: "invitations_applications", en: "Your email and phone on invitations, marketplace applications and unfinished registrations, and a seller shop contact email or phone that is your own.", ar: "بريدك وهاتفك في الدعوات وطلبات السوق والتسجيلات غير المكتملة، وبريد أو هاتف التواصل الخاص بمتجر البائع إذا كان يخصك." },
  { key: "shopper_account", en: "Your linked shopper account, only when you choose to delete it with this request and linked it with a recent strong sign-in; otherwise delete it from your shopper account.", ar: "حساب التسوق المرتبط بك، فقط إذا اخترت حذفه مع هذا الطلب وكان الربط بتسجيل دخول قوي وحديث؛ وإلا احذفه من حساب التسوق نفسه." },
]

export const RETAINED_RECORDS: Text[] = [
  { key: "orders_payments_refunds", en: "Orders, payments and refunds of the businesses you worked for, because businesses must keep their sales and tax books. They refer to you only by an internal id.", ar: "الطلبات والمدفوعات والمبالغ المستردة للأنشطة التي عملت بها، لأن على الأنشطة حفظ سجلات المبيعات والضرائب. تشير إليك برقم داخلي فقط." },
  { key: "invoices_vat_ledger", en: "Invoices, VAT records, the accounting ledger and accounting export events, which are financial and tax records and cannot be changed.", ar: "الفواتير وسجلات ضريبة القيمة المضافة ودفتر الحسابات وأحداث التصدير المحاسبي، وهي سجلات مالية وضريبية لا يمكن تعديلها." },
  { key: "payment_recorder_name", en: "The name shown on payments you recorded and on the history of expenses you changed, because who recorded a payment is part of the financial audit history.", ar: "الاسم الظاهر على المدفوعات التي سجلتها وعلى سجل تعديلات المصروفات، لأن من سجل الدفعة جزء من سجل التدقيق المالي." },
  { key: "audit_approvals", en: "The security audit log, approval requests and their decisions, and the record of this deletion. They hold internal ids only.", ar: "سجل التدقيق الأمني وطلبات الموافقة وقراراتها وسجل هذا الحذف. تحتوي أرقاما داخلية فقط." },
  { key: "session_hashes", en: "Hashes of your revoked sessions, kept only to detect reuse of old sign-in tokens. They hold no personal details.", ar: "بصمات جلساتك الملغاة، للكشف عن إعادة استخدام رموز الدخول القديمة فقط. لا تحتوي بيانات شخصية." },
  { key: "business_content_ids", en: "Products, bookings, uploads and other business records you created. They stay with the business and keep only your internal id.", ar: "المنتجات والحجوزات والملفات وسجلات النشاط الأخرى التي أنشأتها. تبقى لدى النشاط مع رقمك الداخلي فقط." },
  { key: "business_text", en: "Free text you wrote inside a business, such as notes and business memory. It belongs to the business, which can edit it. Files you uploaded to helpdesk conversations stay with the conversation; only their file name is removed.", ar: "النصوص الحرة التي كتبتها داخل نشاط مثل الملاحظات وذاكرة النشاط. تعود للنشاط ويمكنه تعديلها. الملفات التي رفعتها في محادثات المساعدة تبقى مع المحادثة ويزال اسم الملف فقط." },
  { key: "verification_documents", en: "Business verification documents, sealed and kept for the legal retention period; only the file name you gave is removed.", ar: "مستندات توثيق النشاط، مغلقة ومحفوظة لمدة الاحتفاظ القانونية؛ يزال فقط اسم الملف الذي أدخلته." },
  { key: "business_integrations", en: "Integrations the businesses rely on (payment gateway, accounting links, business API keys) stay active and keep only your internal id. Their owners are told.", ar: "التكاملات التي تعتمد عليها الأنشطة (بوابة الدفع وروابط المحاسبة ومفاتيح API للنشاط) تبقى فعالة وتحتفظ برقمك الداخلي فقط. يتم إبلاغ المالكين." },
]

/** What happens to each kind of credential (classification used by the deletion and shown in the preview). */
export type CredentialClass = "personal" | "business" | "ambiguous"
export const CREDENTIAL_CLASSES: { type: string; class: CredentialClass; action: "revoked" | "stays_active" | "kept_strict"; note: string }[] = [
  { type: "app_session", class: "personal", action: "revoked", note: "your own signed-in sessions (refresh tokens)" },
  { type: "sign_in_method", class: "personal", action: "revoked", note: "your linked sign-in methods and Medusa admin sign-in" },
  { type: "push_device", class: "personal", action: "revoked", note: "your device push tokens" },
  { type: "act_as_grant", class: "personal", action: "revoked", note: "act-as grants you used or held" },
  { type: "ai_assistant_connection", class: "personal", action: "revoked", note: "AI assistant connections you authorised through OAuth or a connect code (the gateway grant stops with the key)" },
  { type: "ai_assistant_api_key", class: "ambiguous", action: "kept_strict", note: "an AI assistant key you created directly: revoked as before (the safer rule for the person), listed as an owner decision" },
  { type: "integration_api_client", class: "business", action: "stays_active", note: "integration API clients of a business: stay active, keep only your internal id" },
  { type: "gateway_api_client", class: "business", action: "stays_active", note: "gateway clients: stay active, keep only your internal id" },
  { type: "payment_gateway_account", class: "business", action: "stays_active", note: "payment account credentials of a business (updated_by is an id)" },
  { type: "erp_accounting_link", class: "business", action: "stays_active", note: "ERP and accounting links of a business" },
  { type: "webhook", class: "business", action: "stays_active", note: "business webhooks" },
]

export const RETAINED_KEYS = RETAINED_RECORDS.map((r) => r.key)
export const ERASED_KEYS = ERASED_RECORDS.map((r) => r.key)

const sql = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

/**
 * The linked shopper account of a merchant user, only when the link holds in BOTH directions (user.sedra_customer_id and the customer's
 * sedra_merchant_user_id). Never taken from a request. Returns the customer id or null.
 */
export async function linkedShopperId(c: any, userId: string): Promise<string | null> {
  const [u] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  const customerId = u?.metadata?.sedra_customer_id
  if (!customerId || typeof customerId !== "string") return null
  const cu = await c.resolve(Modules.CUSTOMER).retrieveCustomer(customerId).catch(() => null)
  if (!cu || cu.deleted_at || cu.metadata?.sedra_merchant_user_id !== userId || cu.metadata?.sedra_erased_at) return null
  return cu.id as string
}
export const hasLinkedShopperAccount = async (c: any, userId: string) => !!(await linkedShopperId(c, userId))

/**
 * Whether the merchant request may erase the linked shopper account. All of these must hold (server-recorded at link time by linkCustomerAccount,
 * never from a request; absent keys = not strong):
 *  - the link holds both ways (linkedShopperId) and the link was recorded for THIS customer (`sedra_customer_link_customer` equals it);
 *  - the shopper's own deletion gate (phone_strong) accepted the token at link time (`sedra_customer_link_strength` = strong, the token was also current,
 *    not signed out);
 *  - the shopper's SIGN-IN (the token's `auth_time`, recorded as `sedra_customer_link_auth_at`) is at most 10 minutes old NOW, so the total from the
 *    shopper's sign-in to the deletion decision is at most 10 minutes (the window the shopper route applies to a sign-in). Linking again with a fresh strong sign-in renews it.
 */
export async function shopperDeleteAvailable(c: any, userId: string): Promise<boolean> {
  const cid = await linkedShopperId(c, userId)
  if (!cid) return false
  const [u] = await c.resolve(Modules.USER).listUsers({ id: userId }, { take: 1 })
  const m = u?.metadata ?? {}
  const at = Date.parse(String(m.sedra_customer_link_auth_at ?? ""))
  const { RECENT_SIGN_IN_MIN } = require("./customer-auth")
  if (!(m.sedra_customer_link_strength === "strong" && m.sedra_customer_link_customer === cid && Number.isFinite(at) && Date.now() - at <= RECENT_SIGN_IN_MIN * 60_000 && at <= Date.now() + 60_000)) return false
  // A shopper who signed out AFTER linking has revoked that sign-in (the sign-out marker on their auth identities): it no longer counts.
  const { tokenSignedInAfterMarker } = require("./customer-auth")
  const { rows } = await sql(c).raw(`select app_metadata from auth_identity where deleted_at is null and app_metadata->>'customer_id' = ?`, [cid])
  return (rows as any[]).every((r) => tokenSignedInAfterMarker(r.app_metadata, { auth_time: Math.floor(at / 1000) }))
}

/** Active credentials the person created that businesses keep using, by business: { tenant_id, integration, gateway } (counts only, never a secret or a key column). */
export async function stayingActiveByBusiness(c: any, userId: string) {
  const { rows } = await sql(c).raw(`select id, kind from foulad_api_client where deleted_at is null and status = 'active' and kind <> 'ai_assistant' and created_by = ?`, [userId])
  const svc = c.resolve(TENANT_MODULE)
  const by = new Map<string, { tenant_id: string; integration: number; gateway: number }>()
  for (const r of rows as { id: string; kind: string }[]) {
    const seats = await listAllRows((f, o) => svc.listTenantMembers(f, o), { actor_type: "api_client", actor_id: r.id })
    for (const t of new Set(seats.map((s: any) => s.tenant_id as string))) {
      const cur = by.get(t) ?? { tenant_id: t, integration: 0, gateway: 0 }
      if (r.kind === "gateway") cur.gateway++
      else cur.integration++
      by.set(t, cur)
    }
  }
  return [...by.values()].sort((a, b) => a.tenant_id.localeCompare(b.tenant_id))
}

/**
 * Tells the owners of each business which integrations the deleted person created and that they stay active (counts only, no secrets).
 * Once per business and deletion (an audit row claimed under an advisory lock, like the AI revoke notice); the push is not awaited.
 */
export async function noticeIntegrationsStayActive(c: any, userId: string) {
  const list = await stayingActiveByBusiness(c, userId)
  if (!list.length) return { businesses: 0 }
  const pg = sql(c)
  const svc = c.resolve(TENANT_MODULE)
  const { generateEntityId } = require("@medusajs/framework/utils")
  let notified = 0
  for (const b of list) {
    const claimed = await pg.transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:acct-del:integrations:${b.tenant_id}:${userId}`])
      const seen = (await trx.raw(`select 1 from foulad_audit_log where capability = 'account.deletion.integrations_stay_active' and tenant_id = ? and input_redacted->>'user_id' = ? limit 1`, [b.tenant_id, userId])).rows.length > 0
      if (seen) return false
      await trx.raw(
        `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, duration_ms, created_at, updated_at) values (?, 'system', 'sedra', ?, 'account.deletion.integrations_stay_active', 'sensitive', 'success', 'system', ?::jsonb, ?::jsonb, 0, now(), now())`,
        [generateEntityId(undefined, "aud"), b.tenant_id, JSON.stringify({ user_id: userId, reason: "account_deleted" }), JSON.stringify({ integration: b.integration, gateway: b.gateway })])
      return true
    })
    if (!claimed) continue
    const owners = await svc.listTenantMembers({ tenant_id: b.tenant_id, actor_type: "user", role: "owner" }, { take: 50 })
    const gone = await markedAmong(c, owners.map((o: any) => o.actor_id))
    const to = owners.map((o: any) => o.actor_id as string).filter((id: string) => id !== userId && !gone.has(id))
    const parts = [b.integration ? `${b.integration} integration${b.integration > 1 ? "s" : ""}` : "", b.gateway ? `${b.gateway} gateway connection${b.gateway > 1 ? "s" : ""}` : ""].filter(Boolean).join(" and ")
    const { notifyUsers } = require("./push")
    // Not awaited: a slow push never delays the deletion.
    notifyUsers(c, to, {
      title: "Integrations stay active",
      body: `A team member who was removed created ${parts} for this business. They stay active and only keep an internal id. Review them under AI & Integrations.`,
      data: { type: "ai_connection", tenant_id: b.tenant_id, deep_link: `sedra://business/${b.tenant_id}/ai`, route: "business.ai" },
    }).catch(() => undefined)
    notified++
  }
  return { businesses: list.length, notified }
}

/**
 * The person's own booking staff profile becomes unbookable. Counts only (no names): future bookings still assigned to that staff and services
 * restricted to that staff, so the owners can reassign them. Once per business and deletion (an audit row claimed under an advisory lock);
 * the push is not awaited. Reads the staff rows by `user_id` (kept on the anonymised profile), so a retry computes the same counts.
 */
export async function noticeStaffReassign(c: any, userId: string) {
  const pg = sql(c)
  const { rows: staff } = await pg.raw(`select id, tenant_id from foulad_booking_staff where user_id = ? and deleted_at is null`, [userId])
  if (!staff.length) return { businesses: 0 }
  const svc = c.resolve(TENANT_MODULE)
  const { generateEntityId } = require("@medusajs/framework/utils")
  const by = new Map<string, { bookings: number; services: number }>()
  for (const s of staff as { id: string; tenant_id: string }[]) {
    const b = (await pg.raw(`select count(*)::int as n from foulad_booking where deleted_at is null and tenant_id = ? and staff_id = ? and starts_at > now() and status in ('hold','pending_confirmation','confirmed')`, [s.tenant_id, s.id])).rows[0].n
    const v = (await pg.raw(`select count(*)::int as n from foulad_booking_service where deleted_at is null and tenant_id = ? and status = 'active' and staff_ids is not null and staff_ids @> to_jsonb(?::text)`, [s.tenant_id, s.id])).rows[0].n
    const cur = by.get(s.tenant_id) ?? { bookings: 0, services: 0 }
    by.set(s.tenant_id, { bookings: cur.bookings + b, services: cur.services + v })
  }
  let notified = 0
  for (const [tenantId, n] of by) {
    if (!n.bookings && !n.services) continue
    const claimed = await pg.transaction(async (trx: any) => {
      await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:acct-del:staff:${tenantId}:${userId}`])
      const seen = (await trx.raw(`select 1 from foulad_audit_log where capability = 'account.deletion.staff_reassign' and tenant_id = ? and input_redacted->>'user_id' = ? limit 1`, [tenantId, userId])).rows.length > 0
      if (seen) return false
      await trx.raw(
        `insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, input_redacted, result_summary, duration_ms, created_at, updated_at) values (?, 'system', 'sedra', ?, 'account.deletion.staff_reassign', 'sensitive', 'success', 'system', ?::jsonb, ?::jsonb, 0, now(), now())`,
        [generateEntityId(undefined, "aud"), tenantId, JSON.stringify({ user_id: userId, reason: "account_deleted" }), JSON.stringify({ future_bookings: n.bookings, restricted_services: n.services })])
      return true
    })
    if (!claimed) continue
    const owners = await svc.listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: "owner" }, { take: 50 })
    const gone = await markedAmong(c, owners.map((o: any) => o.actor_id))
    const to = owners.map((o: any) => o.actor_id as string).filter((id: string) => id !== userId && !gone.has(id))
    const { notifyUsers } = require("./push")
    notifyUsers(c, to, {
      title: "Reassign bookings",
      body: `A removed team member's booking profile is no longer bookable. ${n.bookings} upcoming booking${n.bookings === 1 ? " is" : "s are"} still assigned to it and ${n.services} service${n.services === 1 ? " is" : "s are"} restricted to it. Reassign them under Bookings.`,
      data: { type: "booking", tenant_id: tenantId, route: "business.bookings" },
    }).catch(() => undefined)
    notified++
  }
  return { businesses: by.size, notified }
}

/** Hash of the retained-records text, so a client can tell when the wording changed. */
export const retentionTextVersion = () => crypto.createHash("sha256").update(JSON.stringify([ERASED_RECORDS, RETAINED_RECORDS])).digest("hex").slice(0, 12)

export function previewBody(input: { blockers: { sole_owner: { tenant_ids: string[]; vendor_ids: string[]; kind: string | null; reasons: any[] }; platform_admin: boolean }; linked_shopper_account: boolean; shopper_delete_available: boolean; staying_active: { integration: number; gateway: number } }) {
  const blocked = input.blockers.platform_admin || input.blockers.sole_owner.tenant_ids.length > 0
  return {
    can_delete: !blocked,
    irreversible: true,
    blockers: input.blockers,
    linked_shopper_account: input.linked_shopper_account,
    shopper_delete_available: input.shopper_delete_available,
    shopper_account_choice: { request_field: "delete_shopper_account", default: false, applies: input.linked_shopper_account, outcomes: ["unlinked_kept", "deleted", "none"] },
    erased: ERASED_RECORDS,
    retained_records: RETAINED_RECORDS,
    credentials: {
      revoked: CREDENTIAL_CLASSES.filter((x) => x.action !== "stays_active").map((x) => x.type),
      stays_active: CREDENTIAL_CLASSES.filter((x) => x.action === "stays_active").map((x) => x.type),
      stays_active_counts: input.staying_active,
    },
    text_version: retentionTextVersion(),
  }
}
