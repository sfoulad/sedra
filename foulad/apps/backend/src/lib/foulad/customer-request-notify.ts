import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { MARKETPLACE_MODULE } from "../../modules/marketplace"
import { notifyUsers } from "./push"
import { TenantScope } from "./scope"
import { ROLE_FOR_KIND, claimNotification } from "./customer-requests"

/** Concise text in both languages; title/body use the business's default language, data.text carries both. */
const TEXT = {
  cancel: {
    en: (biz: string, n: string) => ({ title: `${biz}: cancellation request #${n}`, body: "The customer asks to cancel this order. Review it in Orders." }),
    ar: (biz: string, n: string) => ({ title: `${biz}: طلب إلغاء #${n}`, body: "يطلب العميل إلغاء هذا الطلب. راجعه في الطلبات." }),
  },
  return: {
    en: (biz: string, n: string) => ({ title: `${biz}: return request #${n}`, body: "The customer asks to return this order. Review it in Orders." }),
    ar: (biz: string, n: string) => ({ title: `${biz}: طلب إرجاع #${n}`, body: "يطلب العميل إرجاع هذا الطلب. راجعه في الطلبات." }),
  },
} as const

/**
 * The "new customer request" notification. Recipients: the business's managers and owners (not vendor seats), plus
 * the managers and owners of each marketplace vendor whose items are on the order (like order.placed). Sender: the
 * assigned specialist role (data.specialist); requires action until a person reviews or decides it
 * (action ref `customer_request:<id>`). Sent at most once per request: the claim is an atomic write on the order.
 * The tenant is derived from the order's sales channel, never trusted from the event.
 */
export async function notifyCustomerRequest(c: any, d: { order_id?: string; request_id?: string; kind?: string }) {
  if (!d.order_id || !d.request_id) return { sent: false, reason: "invalid_event" }
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select id, display_id, sales_channel_id from "order" where id = ? and deleted_at is null`, [d.order_id])
  const o = rows[0]
  const tenantId = o?.sales_channel_id ? await TenantScope.tenantOfSalesChannel(c, o.sales_channel_id) : null
  if (!o || !tenantId) return { sent: false, reason: "no_business" }
  const r = await claimNotification(c, o.id, d.request_id)
  if (!r) return { sent: false, reason: "already_notified" }
  const tenants = c.resolve(TENANT_MODULE)
  const t = await tenants.retrieveTenant(tenantId)
  const members = await tenants.listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: ["manager", "owner"] }, { take: 200 })
  const shares = t.mode === "marketplace" ? await (c.resolve(MARKETPLACE_MODULE) as any).listVendorOrders({ order_id: o.id }, { take: 50 }).catch(() => []) : []
  const vendors = new Set(shares.map((s: any) => s.vendor_id))
  const userIds = members.filter((m: any) => !m.vendor_id || vendors.has(m.vendor_id)).map((m: any) => m.actor_id)
  const kind = r.kind
  const en = TEXT[kind].en(t.name, String(o.display_id)), ar = TEXT[kind].ar(t.settings?.name_ar || t.name, String(o.display_id))
  const lang = String(t.default_locale ?? "").toLowerCase().startsWith("ar") ? ar : en
  // No customer-authored text in the push (lock screens); the reason is in the request itself. The sender is the
  // assigned role (data.specialist / data.sender.key: sales or support); the app shows its name and look from the
  // specialist identity endpoint.
  await notifyUsers(c, userIds, {
    title: lang.title, body: lang.body,
    data: { type: "customer_request", tenant_id: tenantId, order_id: o.id, request_id: r.id, kind, specialist: ROLE_FOR_KIND[kind], sender_role: ROLE_FOR_KIND[kind], text: { en, ar } },
  })
  return { sent: true, recipients: userIds.length }
}
