import { appRoute } from "../../_route"
import { domainStatuses, domainSummary } from "../../../../../lib/foulad/domains"
import { customHostnameCapacity } from "../../../../../lib/foulad/website"

/**
 * GET /sedra/app/admin/domains — every business website hostname with its classification (cached 10 min).
 * Query: refresh=1, include_ignored=0 to hide development/internal test hostnames. Each row carries state,
 * environment, stale, alert, severity, message {en, ar} and action; show alerts only where alert=true.
 * Additive: custom_hostname_capacity { limit, warn_at, database_count, cloudflare_count, in_use, state: ok|warning|full }
 * for the included Cloudflare custom hostnames (warning from 80, full at 100; going over costs money and needs the owner's approval).
 */
export const GET = appRoute({ superAdmin: true, limit: 20 }, async (req) => {
  const q = req.query as any
  const all = await domainStatuses(req.scope, q.refresh === "1")
  const domains = q.include_ignored === "0" ? all.filter((d) => d.environment === "production" || d.environment === "preview") : all
  const custom_hostname_capacity = await customHostnameCapacity(req.scope).catch(() => null)
  return { domains, summary: domainSummary(all), custom_hostname_capacity }
})
