import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { notifyUsers, recipientsFor } from "../lib/foulad/push"
import { TenantScope } from "../lib/foulad/scope"
import { specialistForCapability } from "../lib/foulad/office"
import { TENANT_MODULE } from "../modules/tenant"
import { MARKETPLACE_MODULE } from "../modules/marketplace"
import { currencyDecimals } from "../lib/foulad/money-precision"

/** Push notifications to the Foulad app. Best-effort: failures never affect the business operation. */
export default async function appNotifications({ event, container }: SubscriberArgs<any>) {
  const logger = container.resolve("logger")
  try {
    const tenants: any = container.resolve(TENANT_MODULE)
    if (event.name === "foulad.approval.created") {
      const d = event.data
      const t = await tenants.retrieveTenant(d.tenant_id)
      await notifyUsers(container, await recipientsFor(container, d.tenant_id, d.vendor_id), { title: `${t.name}: approval needed`, body: `${d.summary?.en ?? d.capability} is waiting for your decision.`, data: { type: "approval", approval_id: d.id, tenant_id: d.tenant_id, kind: d.kind ?? null, target_type: d.target?.type ?? null, target_id: d.target?.id ?? null, specialist: specialistForCapability(d.capability) } })
    } else if (event.name === "foulad.application.created") {
      const admins = await tenants.listPlatformAdmins({}, { take: 50 })
      await notifyUsers(container, admins.map((a: any) => a.user_id), { title: "New seller application", body: `${event.data.business_name} wants to join (${event.data.kind === "own_store" ? "own store" : "marketplace vendor"}).`, data: { type: "application", event: "created", application_id: event.data.id } })
    } else if (event.name === "foulad.application.decided") {
      await notifyUsers(container, [event.data.applicant_user_id], { title: event.data.status === "approved" ? "You're approved!" : "Application update", body: event.data.status === "approved" ? `${event.data.business_name} is ready. Open the app to start selling.` : `Your application for ${event.data.business_name} was not approved.`, data: { type: "application_decision", event: "decided", status: event.data.status, application_id: event.data.id } })
    } else if (event.name === "order.placed") {
      const query = container.resolve(ContainerRegistrationKeys.QUERY)
      const { data: [o] }: any = await query.graph({ entity: "order", fields: ["id", "display_id", "total", "currency_code", "sales_channel_id"], filters: { id: event.data.id } })
      if (!o?.sales_channel_id) return
      const tenantId = await TenantScope.tenantOfSalesChannel(container, o.sales_channel_id)
      if (!tenantId) return
      const t = await tenants.retrieveTenant(tenantId)
      const members = await tenants.listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: ["manager", "owner"] }, { take: 200 })
      await notifyUsers(container, members.filter((m: any) => !m.vendor_id).map((m: any) => m.actor_id), { title: `${t.name}: new order #${o.display_id}`, body: `${Number(o.total).toFixed(currencyDecimals(o.currency_code))} ${String(o.currency_code).toUpperCase()}`, data: { type: "order", order_id: o.id, tenant_id: tenantId } })
      if (t.mode === "marketplace") {
        await new Promise((r) => setTimeout(r, 1500)) // let the split subscriber create vendor shares
        const shares = await (container.resolve(MARKETPLACE_MODULE) as any).listVendorOrders({ order_id: o.id }, { take: 50 })
        for (const s of shares) {
          const vm = members.filter((m: any) => m.vendor_id === s.vendor_id).map((m: any) => m.actor_id)
          await notifyUsers(container, vm, { title: `New order #${o.display_id}`, body: `Your items: ${Number(s.subtotal).toFixed(currencyDecimals(s.currency_code))} ${String(s.currency_code).toUpperCase()}`, data: { type: "order", order_id: o.id, tenant_id: tenantId } })
        }
      }
    }
  } catch (e: any) {
    logger.warn(`[foulad] notification failed for ${event.name}: ${e.message}`)
  }
}

export const config: SubscriberConfig = { event: ["foulad.approval.created", "foulad.application.created", "foulad.application.decided", "order.placed"] }
