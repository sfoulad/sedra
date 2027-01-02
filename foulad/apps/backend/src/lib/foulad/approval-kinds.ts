/**
 * How an approval request is presented to people: a kind (which review screen the app opens), a target and a
 * short human summary. Derived from the capability and its input; nothing new is stored.
 */
const KIND: Record<string, string> = {
  "website.publish": "website_publish", "website.rollback": "website_publish",
  // Taking the website offline and bringing it back reuse the website publishing review (no new kind).
  "website.unpublish": "website_publish", "website.republish": "website_publish",
  "catalog.prices.bulk_update": "price_change", "catalog.variants.update": "price_change", "delivery.options.update": "price_change", "bookings.services.upsert": "price_change",
  // Partly gated for API clients (MCP-S-02 review): publishing, visible creates, activation and hiding paid options.
  "catalog.products.create": "price_change", "catalog.products.update": "price_change", "catalog.variants.create": "price_change",
  "delivery.options.create": "price_change", "delivery.options.delete": "price_change", "promotions.create": "price_change", "promotions.set_status": "price_change", "promotions.update": "price_change",
  "catalog.products.delete": "destructive", "promotions.delete": "destructive", "catalog.variants.delete": "destructive",
  "orders.refund": "refund", "orders.cancel": "destructive",
  "payments.record": "payment_proposal", "payments.refund_record": "payment_proposal", "payments.refund_record_external": "payment_proposal", "payments.refund_external_confirm": "payment_proposal", "payments.confirm": "payment_proposal", "payments.reverse": "payment_proposal", "payments.capture_resolutions.propose": "payment_proposal", "payments.paid_session.complete": "payment_proposal",
  "inventory.levels.set": "inventory_adjustment", "inventory.levels.bulk_set": "inventory_adjustment", "bookings.cancel_request": "destructive",
  // Campaigns (D5): scheduling reuses the website publishing review (no new kind reaches the apps).
  "campaigns.schedule": "website_publish", "campaigns.cancel": "config_change", "campaigns.retry": "config_change",
}
const SUMMARY: Record<string, { en: string; ar: string }> = {
  website_publish: { en: "Publish website changes", ar: "نشر تغييرات الموقع" },
  price_change: { en: "Change prices", ar: "تغيير الأسعار" },
  destructive: { en: "Delete or cancel", ar: "حذف أو إلغاء" },
  refund: { en: "Refund a payment", ar: "استرداد مبلغ" },
  payment_proposal: { en: "Proposed payment record: review and record it yourself", ar: "تسجيل دفعة مقترح: راجعه وسجّله بنفسك" },
  inventory_adjustment: { en: "Adjust stock", ar: "تعديل المخزون" },
  config_change: { en: "Change settings", ar: "تغيير الإعدادات" },
}
/** Capability-specific summaries that keep an existing kind (no new kind values reach the apps). */
const CAP_SUMMARY: Record<string, { en: string; ar: string }> = {
  "memory.decisions.decide": { en: "Business decision proposed by an assistant: review and decide", ar: "قرار مقترح من المساعد: راجعه واتخذ القرار" },
  "memory.objectives.set_status": { en: "Change the status of a business objective", ar: "تغيير حالة هدف من أهداف النشاط" },
  "memory.entries.confirm": { en: "Confirm business knowledge saved by an assistant", ar: "تأكيد معلومة حفظها المساعد" },
  "memory.policies.decide": { en: "Business policy: review and decide", ar: "سياسة النشاط: راجعها واتخذ القرار" },
  "memory.plans.decide": { en: "Plan or campaign: review and decide", ar: "خطة أو حملة: راجعها واتخذ القرار" },
  "memory.recommendations.respond": { en: "Recommendation from an assistant: accept or reject", ar: "توصية من المساعد: اقبلها أو ارفضها" },
  "memory.reviews.complete": { en: "Review notes proposed by an assistant", ar: "ملاحظات مراجعة مقترحة من المساعد" },
  "memory.settings.set": { en: "Change Business Workspace settings", ar: "تغيير إعدادات مساحة العمل" },
  "website.unpublish": { en: "Take the website offline (no online orders until it is back)", ar: "إيقاف الموقع مؤقتًا (لا طلبات عبر الإنترنت حتى إعادته)" },
  "website.republish": { en: "Bring the website back online", ar: "إعادة تشغيل الموقع" },
  "campaigns.schedule": { en: "Schedule a storefront campaign", ar: "جدولة حملة على المتجر" },
  "campaigns.cancel": { en: "Cancel a storefront campaign", ar: "إلغاء حملة على المتجر" },
  "campaigns.retry": { en: "Retry a storefront campaign", ar: "إعادة محاولة حملة على المتجر" },
  "orders.customer_requests.decide": { en: "Customer request: review the proposed decision", ar: "طلب عميل: راجع القرار المقترح" },
  "payments.offline_methods.set": { en: "Change how customers can pay (cash on delivery and other offline methods): review and approve", ar: "تغيير طرق الدفع للعملاء (الدفع عند التوصيل وغيرها): راجع ووافق" },
  "finance.expenses.create": { en: "Proposed expense: review and record it yourself", ar: "مصروف مقترح: راجعه وسجّله بنفسك" },
  "finance.expenses.update": { en: "Proposed expense correction: review and approve", ar: "تصحيح مصروف مقترح: راجعه ووافق عليه" },
  "business.profile.update": { en: "Business profile change proposed by an assistant: review and approve (legal identity: owner)", ar: "تغيير مقترح في ملف النشاط التجاري: راجعه ووافق عليه (الهوية القانونية: المالك)" },
  "marketplace.participants.approve": { en: "A business applied to sell in the marketplace: review and admit it", ar: "نشاط تجاري طلب البيع في السوق: راجعه ووافق على انضمامه" },
  "subscription.change": { en: "Change the Sedra package or billing cycle: review and approve", ar: "تغيير باقة سيدرا أو دورة الفوترة: راجع ووافق" },
  "subscription.cancel": { en: "Cancel the Sedra subscription at the end of the period: review and approve", ar: "إلغاء اشتراك سيدرا في نهاية الفترة: راجع ووافق" },
  "finance.purchases.invoice": { en: "Proposed supplier bill: review and record it yourself", ar: "فاتورة مورد مقترحة: راجعها وسجّلها بنفسك" },
  "finance.purchases.pay": { en: "Proposed supplier payment: review and record it yourself", ar: "دفعة مورد مقترحة: راجعها وسجّلها بنفسك" },
  "finance.purchases.suppliers.upsert": { en: "Proposed supplier details: review and record them yourself", ar: "بيانات مورد مقترحة: راجعها وسجّلها بنفسك" },
  "finance.purchases.return": { en: "Proposed supplier credit note: review and record it yourself", ar: "إشعار دائن مقترح من مورد: راجعه وسجّله بنفسك" },
  "finance.purchases.refund": { en: "Proposed supplier refund: review and record it yourself", ar: "استرداد مقترح من مورد: راجعه وسجّله بنفسك" },
  "finance.purchase_orders.create": { en: "Proposed purchase order: review and record it yourself", ar: "أمر شراء مقترح: راجعه وسجّله بنفسك" },
  "finance.purchase_orders.update": { en: "Proposed change to a purchase order: review and record it yourself", ar: "تعديل مقترح على أمر شراء: راجعه وسجّله بنفسك" },
  "finance.purchase_orders.open": { en: "Proposed approval of a purchase order: review and record it yourself", ar: "اعتماد مقترح لأمر شراء: راجعه وسجّله بنفسك" },
  "finance.purchase_orders.cancel": { en: "Proposed cancellation of a purchase order: review and record it yourself", ar: "إلغاء مقترح لأمر شراء: راجعه وسجّله بنفسك" },
  "finance.purchase_orders.receive": { en: "Proposed goods receipt on a purchase order: review and record it yourself", ar: "استلام بضاعة مقترح على أمر شراء: راجعه وسجّله بنفسك" },
  "finance.purchases.advance": { en: "Proposed supplier advance: review and record it yourself", ar: "دفعة مقدمة مقترحة لمورد: راجعها وسجّلها بنفسك" },
  "finance.purchases.advance_allocate": { en: "Proposed supplier advance allocation: review and record it yourself", ar: "تخصيص دفعة مقدمة لمورد مقترح: راجعه وسجّله بنفسك" },
  "customers.relationship.set": { en: "Proposed block, unblock or consent change for a customer: review and approve", ar: "تغيير مقترح لحظر العميل أو إلغاء حظره أو موافقته: راجعه ووافق عليه" },
  "customers.contact.update": { en: "Proposed change to a customer's name, email or phone: review and approve", ar: "تغيير مقترح لاسم العميل أو بريده أو هاتفه: راجعه ووافق عليه" },
  "finance.bank.allocate": { en: "Proposed bank statement allocation: review and approve", ar: "مطابقة مقترحة لبند في كشف الحساب: راجعها ووافق عليها" },
  "finance.bank.allocation.correct": { en: "Proposed correction of a bank statement allocation: review and approve", ar: "تصحيح مقترح لمطابقة كشف الحساب: راجعه ووافق عليه" },
  "finance.bank.allocation.reverse": { en: "Proposed reversal of a bank statement allocation: review and approve", ar: "عكس مقترح لمطابقة كشف الحساب: راجعه ووافق عليه" },
  "finance.bank.clear": { en: "Proposed bank clearance: review and approve", ar: "تسوية بنكية مقترحة: راجعها ووافق عليها" },
  "payments.paid_session.complete": { en: "Complete the order for a captured payment: review the payment and approve", ar: "إكمال الطلب لدفعة محصّلة: راجع الدفعة ووافق" },
  "marketplace.vendors.set_status": { en: "Suspend or reactivate a vendor: review and approve", ar: "إيقاف بائع أو إعادة تفعيله: راجع ووافق" },
  "website.discard_draft": { en: "Discard unpublished website changes: review and approve", ar: "تجاهل تغييرات الموقع غير المنشورة: راجع ووافق" },
  "accounting.reconcile_held_refund": { en: "Proposed reconciliation of a held refund: check the accounting document and approve", ar: "تسجيل مطابقة مقترح لمبلغ مسترد معلّق: تحقق من القيد المحاسبي ووافق" },
  "finance.expenses.delete": { en: "Proposed expense deletion: review and approve", ar: "حذف مصروف مقترح: راجعه ووافق عليه" },
}
export function approvalPresentation(r: { capability: string; tenant_id: string; input?: any; preview?: any }) {
  const kind = KIND[r.capability] ?? "config_change"
  const i = r.input ?? {}
  const target = r.capability.startsWith("website.") ? { type: "website", id: r.tenant_id }
    : r.capability.startsWith("campaigns.") && i.id ? { type: "campaign", id: i.id }
    : i.order_id ? { type: "order", id: i.order_id } : i.booking_id ? { type: "booking", id: i.booking_id }
    : i.record_id ? { type: "payment_record", id: i.record_id }
    : r.capability.startsWith("finance.expenses.") ? (i.id ? { type: "expense", id: i.id } : { type: "business", id: r.tenant_id }) : r.capability.startsWith("memory.") ? { type: "business", id: r.tenant_id } : i.id ? { type: r.capability.split(".")[0], id: i.id } : { type: "business", id: r.tenant_id }
  const s = CAP_SUMMARY[r.capability] ?? SUMMARY[kind]
  const amount = i.amount !== undefined ? ` (${i.amount}${i.method ? `, ${i.method}` : ""})` : ""
  return { kind, target, summary: { en: s.en + amount, ar: s.ar + amount } }
}
