import { appRoute } from "../../../_route"
import { COMMERCE_CALENDAR_MODULE } from "../../../../../../modules/commerce-calendar"
import { featureEnabled } from "../../../../../../lib/foulad/feature-flags"
import { FouladError } from "../../../../../../lib/foulad/errors"

/** GET /sedra/app/admin/calendar/occurrences?status=tentative — Sedra's calendar occurrences to review (super admin; private). */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  if (!featureEnabled("campaigns")) throw new FouladError("forbidden", "This feature is not enabled", { reason: "feature_disabled", feature: "campaigns" })
  const q: any = req.query ?? {}
  const status = ["tentative", "confirmed", "cancelled"].includes(q.status) ? q.status : "tentative"
  const rows = await (req.scope as any).resolve(COMMERCE_CALENDAR_MODULE).listCalendarOccurrences({ tenant_id: null, status }, { take: 500, order: { starts_on: "ASC" } })
  return { occurrences: rows.map((o: any) => ({ id: o.id, event_key: o.event_key, country: o.country, year: o.year, starts_on: o.starts_on, ends_on: o.ends_on, timezone: o.timezone, status: o.status, confidence: o.confidence, confirmed_by: o.confirmed_by, confirmed_at: o.confirmed_at })) }
})
