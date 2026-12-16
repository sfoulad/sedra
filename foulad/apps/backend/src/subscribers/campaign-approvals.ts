import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { featureEnabled } from "../lib/foulad/feature-flags"
import { markPendingApproval } from "../lib/foulad/campaigns"

/** An assistant asked to schedule a campaign: the campaign shows as waiting for approval (best-effort). */
export default async function campaignApprovals({ event, container }: SubscriberArgs<any>) {
  if (!featureEnabled("campaigns") || event.data?.capability !== "campaigns.schedule") return
  try { await markPendingApproval(container, event.data.id) } catch (e: any) { container.resolve("logger")?.warn?.(`[sedra-campaigns] pending approval: ${e?.message ?? e}`) }
}

export const config: SubscriberConfig = { event: "foulad.approval.created" }
