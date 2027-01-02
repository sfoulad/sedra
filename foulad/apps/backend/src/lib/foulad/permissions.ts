import { ROLE_RANK, roleIn, vendorScopeIn, type Actor, type Role } from "./authz"
import { isActingIn, ACT_AS_DENIED_PERMISSIONS } from "./act-as-audit"

/**
 * Business permissions on top of team roles. Each permission has a default minimum role; a business owner can
 * grant it to, or withdraw it from, an individual team member (per user). Owners always hold every permission.
 * Overrides live in the business settings (`permission_overrides`), so no other configuration is needed.
 */
export const PERMISSIONS = {
  "payments.record": { default_min_role: "manager", label: { en: "Record offline payments", ar: "تسجيل المدفوعات غير الإلكترونية" }, description: "Record cash, bank transfer and card terminal payments received against orders and reservations." },
  "payments.confirm": { default_min_role: "manager", label: { en: "Confirm recorded payments", ar: "تأكيد المدفوعات المسجلة" }, description: "Mark a recorded payment as checked (for example against the bank statement or the cash drawer)." },
  "payments.refund_record": { default_min_role: "manager", label: { en: "Record offline refunds", ar: "تسجيل المبالغ المستردة" }, description: "Record money given back to a customer outside an online gateway." },
  "payments.refund_record_external": { default_min_role: "manager", label: { en: "Record refunds completed at the provider", ar: "تسجيل المبالغ المستردة لدى مزود الدفع" }, description: "Record a refund that was already completed outside Sedra (for example in the BENEFIT merchant portal). Nothing is sent to the provider." },
  "payments.refund_external_confirm": { default_min_role: "owner", label: { en: "Confirm refunds completed at the provider", ar: "تأكيد المبالغ المستردة لدى مزود الدفع" }, description: "Confirm a refund recorded from the provider portal after checking it, so the order and financial records are updated." },
  "payments.capture_resolve_propose": { default_min_role: "manager", label: { en: "Propose payment capture resolutions", ar: "اقتراح معالجة تحصيل المدفوعات" }, description: "Propose, with evidence, whether a payment capture with an unknown outcome was captured or not. Another person decides." },
  "payments.capture_resolve_approve": { default_min_role: "owner", label: { en: "Approve payment capture resolutions", ar: "اعتماد معالجة تحصيل المدفوعات" }, description: "Check the evidence and approve or reject a proposed resolution made by another person. A capture is recorded only when the provider confirms it." },
  "payments.reverse": { default_min_role: "owner", label: { en: "Reverse recorded payments", ar: "عكس المدفوعات المسجلة" }, description: "Reverse a payment that was recorded by mistake. The original entry and the reversal both stay in the history." },
  "payments.complete_paid_session": { default_min_role: "manager", label: { en: "Complete orders for captured payments", ar: "إكمال الطلبات للدفعات المحصّلة" }, description: "Place the order for a payment the provider captured when the cart was never completed, after the amount, stock and checkout details are revalidated. Never charges or refunds." },
  "orders.returns.receive": { default_min_role: "owner", label: { en: "Confirm receipt of customer returns", ar: "تأكيد استلام مرتجعات العملاء" }, description: "Confirm that returned goods physically arrived (per line: received and damaged quantities). Receiving restocks the goods and credits the customer's invoice through the accounting ledger. Owners hold it; a manager or operator holds it only when an owner grants it to that person." },
  "expenses.record": { default_min_role: "manager", label: { en: "Record business expenses", ar: "تسجيل مصروفات النشاط" }, description: "Record, correct and delete business expenses (rent, salaries, purchases and other costs). Every change is kept in the expense history." },
  "invoices.issue": { default_min_role: "manager", label: { en: "Issue invoices and credit notes", ar: "إصدار الفواتير وإشعارات الدائن" }, description: "Issue tax invoices and credit notes through the accounting ledger and download issued documents. Issued documents are never edited; a mistake is corrected by a credit note." },
  "quotations.manage": { default_min_role: "operator", label: { en: "Manage quotations", ar: "إدارة عروض الأسعار" }, description: "Prepare, send, record the answer to and convert quotations." },
  "departments.manage": { default_min_role: "manager", label: { en: "Manage departments", ar: "إدارة الأقسام" }, description: "Create departments in the accounting ledger." },
  "assets.manage": { default_min_role: "manager", label: { en: "Manage fixed assets", ar: "إدارة الأصول الثابتة" }, description: "Record fixed assets (equipment, furniture, vehicles) in the accounting ledger." },
  "budgets.manage": { default_min_role: "manager", label: { en: "Manage budgets", ar: "إدارة الميزانيات" }, description: "Set yearly expense budgets in the accounting ledger." },
  "banking.manage": { default_min_role: "manager", label: { en: "Manage bank accounts and reconciliation", ar: "إدارة الحسابات البنكية والمطابقة" }, description: "Mark bank items cleared in the accounting ledger and check them against a bank statement balance." },
  "banking.reconcile": { default_min_role: "manager", label: { en: "Match bank statement lines to ledger items", ar: "مطابقة بنود كشف الحساب مع القيود" }, description: "Allocate bank statement lines to payments, deposits, refunds and expenses, and correct an allocation. Reversing an allocation needs the owner by default. Every allocation, correction and reversal is kept in the history." },
  "purchasing.manage": { default_min_role: "manager", label: { en: "Manage purchasing", ar: "إدارة المشتريات" }, description: "Record supplier bills, supplier payments, supplier credit notes and refunds, and save supplier details in the accounting ledger." },
  "finance.documents.download": { default_min_role: "manager", label: { en: "Download financial documents", ar: "تنزيل المستندات المالية" }, description: "Download invoice and quotation PDFs, expense and payment receipts and attachments. Never available to a Sedra administrator acting as the business." },
  "support.view": { default_min_role: "operator", label: { en: "View support conversations", ar: "عرض محادثات الدعم" }, description: "Read support conversations and internal notes (Helpdesk)." },
  "support.reply": { default_min_role: "operator", label: { en: "Reply to support conversations", ar: "الرد على محادثات الدعم" }, description: "Reply, add internal notes, take a conversation and send attachments (Helpdesk)." },
  "support.manage": { default_min_role: "manager", label: { en: "Manage support conversations", ar: "إدارة محادثات الدعم" }, description: "Assign conversations and change their status, priority and category, close and reopen them (Helpdesk)." },
  "customers.manage": { default_min_role: "manager", label: { en: "Manage customer records", ar: "إدارة سجلات العملاء" }, description: "Edit private customer notes, correct the name, email and phone of customers this business created itself, withdraw marketing consent and block or unblock a customer for this business." },
  "customers.notes": { default_min_role: "manager", inherits: "customers.manage", label: { en: "Edit customer notes", ar: "تعديل ملاحظات العملاء" }, description: "Edit the business's private notes about a customer. Follows Manage customer records unless granted or withdrawn on its own." },
  "vat.manage": { default_min_role: "manager", label: { en: "Manage VAT returns", ar: "إدارة إقرارات ضريبة القيمة المضافة" }, description: "Prepare VAT returns from the accounting ledger when available. Reading the VAT report needs only the reports role." },
} as const satisfies Record<string, { default_min_role: Role; inherits?: string; label: { en: string; ar: string }; description: string }>

export type PermissionKey = keyof typeof PERMISSIONS
export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as PermissionKey[]

type TenantLike = { id: string; settings?: any }
const overridesOf = (t: TenantLike): Record<string, Record<string, boolean>> => {
  const s = typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings
  return (s?.permission_overrides ?? {}) as Record<string, Record<string, boolean>>
}

/** A person's explicit grant or withdrawal; a permission with `inherits` follows that one's until set itself. */
const overrideFor = (o: Record<string, Record<string, boolean>>, key: PermissionKey, userId: string): boolean | undefined => {
  const parent = (PERMISSIONS[key] as { inherits?: PermissionKey }).inherits
  return o[key]?.[userId] ?? (parent ? o[parent]?.[userId] : undefined)
}

/** Effective permission for a role plus an optional per-user override. */
export function permissionFor(role: Role | null, override: boolean | undefined, key: PermissionKey) {
  if (!role) return false
  if (role === "owner") return true
  if (override !== undefined) return override
  return ROLE_RANK[role] >= ROLE_RANK[PERMISSIONS[key].default_min_role]
}

export function hasPermission(actor: Actor, t: TenantLike, key: PermissionKey) {
  const role = roleIn(actor, t.id)
  if (actor.type !== "user") return false // machines never hold people permissions
  // Act as Business: the manager role's defaults for this business and nothing more (no per-person grants or withdrawals).
  // Financial permissions are never held while acting (act-as-audit.ts).
  if (isActingIn(actor, t.id)) return !(ACT_AS_DENIED_PERMISSIONS as readonly string[]).includes(key) && permissionFor(role, undefined, key)
  return permissionFor(role, overrideFor(overridesOf(t), key, actor.id), key)
}

/** Permissions of each member (for the team screen). */
export function memberPermissions(t: TenantLike, userId: string, role: Role) {
  const o = overridesOf(t)
  return Object.fromEntries(PERMISSION_KEYS.map((k) => [k, { allowed: permissionFor(role, overrideFor(o, k, userId), k), source: role === "owner" ? "owner" : overrideFor(o, k, userId) !== undefined ? "granted_or_revoked" : "role_default" }]))
}

/**
 * The signed-in identity's own effective permissions in one business (`GET /me`, `GET /experience`,
 * `tenant.config.get`). Same shape as `memberPermissions`, with sources `owner`, `granted_or_revoked`, `role_default`,
 * plus `vendor_seat` (vendor seats hold none of these business-level permissions), `machine` (assistants and
 * integrations never hold people permissions) and `none` (no role in the business). Server-derived only: the caller's
 * own record, never another person's, so it exposes nothing the person could not already be told.
 */
export function actorPermissions(actor: Actor, t: TenantLike) {
  const role = roleIn(actor, t.id)
  const fixed = (source: string) => Object.fromEntries(PERMISSION_KEYS.map((k) => [k, { allowed: false, source }]))
  if (actor.type !== "user") return fixed("machine")
  if (!role) return fixed("none")
  if (!actor.platformAdmin && vendorScopeIn(actor, t.id)) return fixed("vendor_seat")
  if (isActingIn(actor, t.id)) return Object.fromEntries(PERMISSION_KEYS.map((k) => (ACT_AS_DENIED_PERMISSIONS as readonly string[]).includes(k) ? [k, { allowed: false, source: "act_as_restricted" }] : [k, { allowed: permissionFor(role, undefined, k), source: role === "owner" ? "owner" : "role_default" }]))
  return memberPermissions(t, actor.id, role)
}

export function withOverride(t: TenantLike, key: PermissionKey, userId: string, allowed: boolean | null) {
  const o = { ...overridesOf(t) }
  const m = { ...(o[key] ?? {}) }
  if (allowed === null) delete m[userId]
  else m[userId] = allowed
  o[key] = m
  return o
}

export const permissionCatalog = () => PERMISSION_KEYS.map((k) => ({ key: k, ...PERMISSIONS[k] }))
