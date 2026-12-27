import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { officeSettingsOf, SPECIALIST_KEYS } from "./specialist-identity"
import { senderFrom } from "./notification-meta"
import { TENANT_MODULE } from "../../modules/tenant"
import { auditDecorations, type DecisionAudience } from "./approval-decision-audit"

/**
 * Business activity timeline (docs/contracts/business-activity.md): what happened in a business, worded for its owner.
 * Built from the audit log (foulad_audit_log) through an ALLOW-LIST of business actions; everything else (reads,
 * previews, dry runs, refusals, discovery, briefings, sign-in, polling) is never shown. The complete audit record stays
 * available unchanged through operations.audit_log.
 */

type L = { en: string; ar: string }
export type ActivitySubject = "order" | "booking" | "product" | "payment" | "customer" | "customer_request" | "website" | "inventory" | "report" | "promotion" | "expense" | "purchase" | "quotation" | "delivery" | "approval"
type Kind = { kind: string; subject: ActivitySubject; title: L; many?: (n: number) => L }

const k = (kind: string, subject: ActivitySubject, en: string, ar: string, many?: (n: number) => L): Kind => ({ kind, subject, title: { en, ar }, many })

/** capability (success rows only) -> business event. Order of keys is irrelevant. */
export const ACTIVITY_KINDS: Record<string, Kind> = {
  "orders.create": k("order.created", "order", "Order created", "تم إنشاء طلب"),
  "orders.accept": k("order.accepted", "order", "Order accepted", "تم قبول الطلب"),
  "orders.prepare": k("order.preparing", "order", "Order being prepared", "جارٍ تجهيز الطلب"),
  "orders.ready": k("order.ready", "order", "Order ready", "الطلب جاهز"),
  "orders.fulfillment.create": k("order.fulfilled", "order", "Order packed", "تم تجهيز الطلب للشحن"),
  "orders.shipment.create": k("order.shipped", "order", "Order shipped", "تم شحن الطلب"),
  "orders.delivery.mark_delivered": k("order.delivered", "order", "Order delivered", "تم توصيل الطلب"),
  "orders.cancel": k("order.cancelled", "order", "Order cancelled", "تم إلغاء الطلب"),
  "orders.refund": k("payment.refunded", "payment", "Payment refunded", "تم استرداد مبلغ"),
  "orders.customer_requests.decide": k("customer_request.decided", "customer_request", "Customer request answered", "تم الرد على طلب العميل"),
  "payments.record": k("payment.recorded", "payment", "Payment recorded", "تم تسجيل دفعة"),
  "payments.confirm": k("payment.confirmed", "payment", "Payment confirmed", "تم تأكيد الدفعة"),
  "payments.refund_record": k("payment.refund_recorded", "payment", "Refund recorded", "تم تسجيل استرداد"),
  "payments.paid_session.complete": k("order.completed_from_paid_session", "order", "Order completed for a captured payment", "تم إكمال الطلب لدفعة محصّلة"),
  "payments.reverse": k("payment.reversed", "payment", "Payment record reversed", "تم عكس تسجيل الدفعة"),
  "bookings.payment.record": k("booking.payment_recorded", "booking", "Booking payment recorded", "تم تسجيل دفعة الحجز"),
  "bookings.confirm": k("booking.confirmed", "booking", "Booking confirmed", "تم تأكيد الحجز"),
  "bookings.cancel": k("booking.cancelled", "booking", "Booking cancelled", "تم إلغاء الحجز"),
  "bookings.reschedule": k("booking.rescheduled", "booking", "Booking rescheduled", "تم تغيير موعد الحجز"),
  "bookings.assign": k("booking.assigned", "booking", "Booking assigned", "تم إسناد الحجز"),
  "inventory.levels.set": k("inventory.updated", "inventory", "Stock updated", "تم تحديث المخزون", (n) => ({ en: `Stock updated for ${n} items`, ar: `تم تحديث المخزون لـ ${n} أصناف` })),
  "inventory.levels.bulk_set": k("inventory.updated", "inventory", "Stock updated", "تم تحديث المخزون", (n) => ({ en: `Stock updated ${n} times`, ar: `تم تحديث المخزون ${n} مرات` })),
  "catalog.products.create": k("product.created", "product", "Product added", "تمت إضافة منتج", (n) => ({ en: `${n} products added`, ar: `تمت إضافة ${n} منتجات` })),
  "catalog.products.update": k("product.updated", "product", "Product updated", "تم تحديث منتج", (n) => ({ en: `${n} product updates`, ar: `${n} تحديثات على المنتجات` })),
  "catalog.products.delete": k("product.deleted", "product", "Product removed", "تمت إزالة منتج", (n) => ({ en: `${n} products removed`, ar: `تمت إزالة ${n} منتجات` })),
  "catalog.variants.create": k("product.updated", "product", "Product option added", "تمت إضافة خيار للمنتج"),
  "catalog.variants.update": k("product.updated", "product", "Product option updated", "تم تحديث خيار المنتج"),
  "catalog.variants.delete": k("product.updated", "product", "Product option removed", "تمت إزالة خيار من المنتج"),
  "catalog.prices.bulk_update": k("price.updated", "product", "Prices updated", "تم تحديث الأسعار"),
  "promotions.create": k("promotion.created", "promotion", "Promotion created", "تم إنشاء عرض"),
  "promotions.set_status": k("promotion.status_changed", "promotion", "Promotion status changed", "تم تغيير حالة العرض"),
  "website.publish": k("website.published", "website", "Website published", "تم نشر الموقع"),
  "website.republish": k("website.published", "website", "Website published", "تم نشر الموقع"),
  "website.rollback": k("website.rolled_back", "website", "Website restored to an earlier version", "تمت استعادة نسخة سابقة من الموقع"),
  "website.unpublish": k("website.unpublished", "website", "Website taken offline", "تم إيقاف نشر الموقع"),
  "delivery.options.create": k("delivery.updated", "delivery", "Delivery option added", "تمت إضافة خيار توصيل"),
  "delivery.options.update": k("delivery.updated", "delivery", "Delivery option updated", "تم تحديث خيار التوصيل"),
  "delivery.options.delete": k("delivery.updated", "delivery", "Delivery option removed", "تمت إزالة خيار توصيل"),
  "finance.expenses.create": k("expense.recorded", "expense", "Expense recorded", "تم تسجيل مصروف"),
  "finance.expenses.update": k("expense.updated", "expense", "Expense corrected", "تم تصحيح مصروف"),
  "finance.expenses.delete": k("expense.deleted", "expense", "Expense removed", "تم حذف مصروف"),
  "finance.purchases.invoice": k("purchase.recorded", "purchase", "Supplier bill recorded", "تم تسجيل فاتورة مورد"),
  "finance.purchases.pay": k("purchase.paid", "purchase", "Supplier paid", "تم الدفع للمورد"),
  "finance.purchases.suppliers.upsert": k("supplier.saved", "purchase", "Supplier saved", "تم حفظ بيانات مورد"),
  "finance.purchases.return": k("purchase.returned", "purchase", "Supplier credit note recorded", "تم تسجيل إشعار دائن من مورد"),
  "finance.purchases.refund": k("purchase.refunded", "purchase", "Supplier refund recorded", "تم تسجيل استرداد من مورد"),
  "finance.purchase_orders.create": k("purchase_order.created", "purchase", "Purchase order drafted", "تمت صياغة أمر شراء"),
  "finance.purchase_orders.update": k("purchase_order.updated", "purchase", "Purchase order changed", "تم تعديل أمر شراء"),
  "finance.purchase_orders.open": k("purchase_order.opened", "purchase", "Purchase order approved", "تم اعتماد أمر شراء"),
  "finance.purchase_orders.cancel": k("purchase_order.cancelled", "purchase", "Purchase order cancelled", "تم إلغاء أمر شراء"),
  "finance.purchase_orders.receive": k("purchase_order.received", "purchase", "Goods received on a purchase order", "تم استلام بضاعة على أمر شراء"),
  "finance.purchases.advance": k("supplier.advance_paid", "purchase", "Supplier advance recorded", "تم تسجيل دفعة مقدمة لمورد"),
  "finance.purchases.advance_allocate": k("supplier.advance_allocated", "purchase", "Supplier advance applied to a bill", "تم تطبيق دفعة مقدمة على فاتورة مورد"),
  "finance.cost_centers.upsert": k("cost_center.created", "report", "Cost center added", "تمت إضافة مركز تكلفة"),
  "finance.assets.acquire": k("asset.recorded", "purchase", "Fixed asset recorded", "تم تسجيل أصل ثابت"),
  "finance.budgets.set": k("budget.set", "report", "Budget set", "تم تحديد ميزانية"),
  "finance.departments.upsert": k("department.created", "report", "Department added", "تمت إضافة قسم"),
  "finance.bank_accounts.upsert": k("bank_account.added", "payment", "Bank account added", "تمت إضافة حساب بنكي"),
  "finance.bank_statements.import": k("bank.statement_imported", "payment", "Bank statement imported", "تم استيراد كشف حساب بنكي"),
  "finance.vat.close_period": k("vat.period_closed", "report", "VAT period closed", "تم إغلاق فترة ضريبة القيمة المضافة"),
  "finance.vat.record_payment": k("vat.payment_recorded", "payment", "VAT payment recorded", "تم تسجيل سداد ضريبة القيمة المضافة"),
  "finance.opening_receivables.import": k("opening_receivables.imported", "report", "Opening receivables imported", "تم استيراد الأرصدة الافتتاحية للذمم المدينة"),
  "finance.bank.allocate": k("bank.allocated", "payment", "Bank statement line allocated", "تمت مطابقة بند من كشف الحساب"),
  "finance.bank.allocation.correct": k("bank.allocation_corrected", "payment", "Bank allocation corrected", "تم تصحيح مطابقة بنكية"),
  "finance.bank.allocation.reverse": k("bank.allocation_reversed", "payment", "Bank allocation reversed", "تم عكس مطابقة بنكية"),
  "finance.bank.clear": k("bank.cleared", "payment", "Bank items reconciled", "تمت مطابقة بنود البنك"),
  "finance.quotations.send": k("quotation.sent", "quotation", "Quotation sent", "تم إرسال عرض سعر"),
  "finance.quotations.convert": k("quotation.converted", "quotation", "Quotation turned into an order", "تم تحويل عرض السعر إلى طلب"),
  "finance.quotations.lost": k("quotation.lost", "quotation", "Quotation marked as lost", "تم تسجيل عرض السعر كخاسر"),
}
/** A human refused an approval request (pipeline.decideApproval writes a `denied` row with result_summary.approval_id). */
const REJECTED: Kind = k("approval.rejected", "approval", "Request declined", "تم رفض الطلب")

/** Same actor and kind within this window fold into one event ("Stock updated for 12 items"). */
export const BURST_MS = 10 * 60 * 1000

export type ActivityEvent = {
  id: string
  at: string
  kind: string
  title: string
  summary: string | null
  count: number
  actor: { type: "person" | "specialist" | "assistant" | "system"; id: string | null; name: string; specialist: string | null }
  subject: { type: ActivitySubject; id: string | null; label: string | null }
  /** Additive: the decision block of the approval this event belongs to (who decided, role, time), when it has one. */
  approval?: unknown
  /** Additive: the QA/test marker the reports use. */
  is_test?: boolean
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null)
const SUBJECT_ID_KEYS: Partial<Record<ActivitySubject, string[]>> = {
  order: ["order_id", "id"], booking: ["booking_id", "id"], product: ["product_id", "id"], payment: ["payment_id", "record_id", "order_id"],
  customer_request: ["request_id", "id"], promotion: ["promotion_id", "id"], expense: ["expense_id", "id"], purchase: ["event_id", "purchase_event_id"],
  quotation: ["quotation_id", "id"], delivery: ["option_id", "id"], approval: ["approval_id"],
}
/** Ids only, from what the audit already holds (redacted input and result); never customer content. */
function subjectOf(kind: Kind, row: any) {
  const pick = (o: any) => {
    for (const key of SUBJECT_ID_KEYS[kind.subject] ?? []) { const v = str(o?.[key]); if (v) return v }
    return null
  }
  const id = pick(row.result_summary) ?? pick(row.input_redacted)
  const display = row.result_summary?.display_id ?? row.result_summary?.order?.display_id ?? row.input_redacted?.display_id
  const label = kind.subject === "order" && (typeof display === "number" || typeof display === "string") ? `#${display}` : null
  return { type: kind.subject, id, label }
}

/** Language of the request: Arabic when Accept-Language prefers it, otherwise English. */
export const langOf = (acceptLanguage: unknown): "en" | "ar" => (/^\s*ar\b/i.test(String(acceptLanguage ?? "")) ? "ar" : "en")

const ASSISTANT: L = { en: "Assistant", ar: "المساعد" }
const PERSON: L = { en: "A team member", ar: "أحد أعضاء الفريق" }
const SEDRA: L = { en: "Sedra", ar: "سيدرا" }

/** The workforce actor id is `sedra_workforce:<tenant>:<specialist>` or `sedra_workforce:<specialist>`. */
const specialistOfActor = (id: string) => {
  const key = id.startsWith("sedra_workforce:") ? id.split(":").pop()! : null
  return key && (SPECIALIST_KEYS as string[]).includes(key) ? key : null
}

type Raw = { tenant_id?: string | null; id: string; created_at: Date | string; actor_type: string; actor_id: string; capability: string; status: string; input_redacted: any; result_summary: any }

const PAGE_MAX = 100

/** The business timeline, newest first. `cursor` is opaque (the last raw row scanned). */
export async function listBusinessActivity(c: any, tenantId: string, o: { limit?: number; cursor?: string | null; lang?: "en" | "ar"; audience?: DecisionAudience } = {}) {
  const limit = Math.min(Math.max(Number.isFinite(o.limit) ? Number(o.limit) : 50, 1), PAGE_MAX)
  const lang = o.lang ?? "en"
  let before: { at: string; id: string } | null = null
  if (o.cursor) {
    try {
      const [at, id] = JSON.parse(Buffer.from(o.cursor, "base64url").toString("utf8"))
      if (typeof at !== "string" || typeof id !== "string" || Number.isNaN(Date.parse(at))) throw new Error("bad")
      before = { at, id }
    } catch {
      throw new FouladError("invalid_input", "Invalid cursor", { reason: "invalid_cursor" })
    }
  }
  const caps = Object.keys(ACTIVITY_KINDS)
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  // Raw rows are over-fetched so a burst folded into one event still fills the page; the cursor follows the raw rows.
  const take = limit * 4 + 1
  const { rows } = (await pg.raw(
    `select id, tenant_id, created_at, actor_type, actor_id, capability, status, input_redacted, result_summary
       from foulad_audit_log
      where tenant_id = ? and deleted_at is null
        and ((status = 'success' and capability in (${caps.map(() => "?").join(", ")}))
          or (status = 'denied' and actor_type = 'user' and result_summary->>'approval_id' is not null and result_summary->>'decision' = 'reject'))
        ${before ? "and (created_at, id) < (?::timestamptz, ?)" : ""}
      order by created_at desc, id desc
      limit ?`,
    [tenantId, ...caps, ...(before ? [before.at, before.id] : []), take]
  )) as { rows: Raw[] }

  const more = rows.length === take
  const scanned = more ? rows.slice(0, take - 1) : rows
  const office = await officeSettingsOf(c, tenantId).then((r: any) => r.office, () => ({}))
  const people = await personNames(c, [...new Set(scanned.filter((r) => r.actor_type === "user").map((r) => r.actor_id))])
  const clients = await clientNames(c, [...new Set(scanned.filter((r) => r.actor_type === "api_client").map((r) => r.actor_id))])

  const actorOf = (r: Raw): ActivityEvent["actor"] => {
    if (r.actor_type === "user") return { type: "person", id: r.actor_id, name: people.get(r.actor_id) ?? PERSON[lang], specialist: null }
    if (r.actor_type === "api_client") return { type: "assistant", id: r.actor_id, name: clients.get(r.actor_id) ?? ASSISTANT[lang], specialist: null }
    if (r.actor_type === "system") {
      const sp = specialistOfActor(r.actor_id)
      if (sp) {
        const s = senderFrom(sp, tenantId, office)
        return { type: "specialist", id: s.specialist_id ?? sp, name: s.name?.[lang] ?? s.display_name, specialist: sp }
      }
      if (r.actor_id === "sedra_ai") return { type: "assistant", id: null, name: SEDRA[lang], specialist: null }
    }
    return { type: "system", id: null, name: SEDRA[lang], specialist: null }
  }

  const events: ActivityEvent[] = []
  const rawOf = new Map<ActivityEvent, Raw>()
  const lastAt = new Map<ActivityEvent, number>()
  let lastRaw: Raw | null = null
  for (const r of scanned) {
    const kind = r.status === "denied" ? REJECTED : ACTIVITY_KINDS[r.capability]
    if (!kind) { lastRaw = r; continue }
    const actor = actorOf(r)
    const prev = events[events.length - 1]
    const at = new Date(r.created_at)
    // Bursts: the same actor doing the same kind of change within BURST_MS of the previous row of the burst (newest first).
    if (prev && prev.kind === kind.kind && prev.actor.type === actor.type && prev.actor.id === actor.id && kind.many
      && (lastAt.get(prev) ?? 0) - at.getTime() <= BURST_MS) {
      prev.count++
      lastAt.set(prev, at.getTime())
      prev.title = kind.many(prev.count)[lang]
      prev.subject = { type: kind.subject, id: null, label: null }
      lastRaw = r
      continue
    }
    if (events.length === limit) break
    const ev: ActivityEvent = { id: `act_${r.id}`, at: at.toISOString(), kind: kind.kind, title: kind.title[lang], summary: null, count: 1, actor, subject: subjectOf(kind, r) }
    events.push(ev)
    rawOf.set(ev, r)
    lastAt.set(ev, at.getTime())
    lastRaw = r
  }
  // Approval-gated events carry who decided (minimised for the audience); every event carries the test marker.
  const extra = await auditDecorations(c, events.map((e) => rawOf.get(e)!), o.audience ?? "person")
  events.forEach((e, i) => { e.is_test = extra[i].is_test; if (extra[i].approval) e.approval = extra[i].approval })
  const stoppedEarly = lastRaw !== null && lastRaw !== scanned[scanned.length - 1]
  const next = (more || stoppedEarly) && lastRaw
    ? Buffer.from(JSON.stringify([new Date(lastRaw.created_at).toISOString(), lastRaw.id])).toString("base64url")
    : null
  return { events, next_cursor: next }
}

export async function personNames(c: any, ids: string[]) {
  const out = new Map<string, string>()
  if (!ids.length) return out
  try {
    const users = await c.resolve(Modules.USER).listUsers({ id: ids }, { take: ids.length, select: ["id", "first_name", "last_name"] })
    for (const u of users) {
      const n = [u.first_name, u.last_name].filter((x: any) => typeof x === "string" && x.trim()).join(" ").trim()
      if (n) out.set(u.id, n.slice(0, 80))
    }
  } catch { /* names are cosmetic: fall back to "A team member" */ }
  return out
}

export async function clientNames(c: any, ids: string[]) {
  const out = new Map<string, string>()
  if (!ids.length) return out
  try {
    const rows = await c.resolve(TENANT_MODULE).listApiClients({ id: ids }, { take: ids.length, select: ["id", "name"] })
    for (const r of rows) if (typeof r.name === "string" && r.name.trim()) out.set(r.id, r.name.trim().slice(0, 80))
  } catch { /* fall back to "Assistant" */ }
  return out
}
