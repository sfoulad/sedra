import { appRoute } from "../../../../../_route"
import { ConfirmInput, confirmOccurrence } from "../../../../../../../../lib/foulad/calendar"
import { onOccurrenceChanged } from "../../../../../../../../lib/foulad/campaigns"
import { audit } from "../../../../../../../../lib/foulad/admin-audit"
import { featureEnabled } from "../../../../../../../../lib/foulad/feature-flags"
import { FouladError } from "../../../../../../../../lib/foulad/errors"

/**
 * POST /sedra/app/admin/calendar/occurrences/:id/confirm { starts_on, ends_on, status? } (super admin; private) —
 * confirms a tentative date (for example after the Hijri moon sighting) or cancels an occurrence. If the dates
 * changed, linked campaigns waiting for approval, scheduled or failed return to draft and their businesses are told;
 * nothing shifts on its own. Audited.
 */
export const POST = appRoute({ superAdmin: true, limit: 30, body: ConfirmInput }, async (req, b, ctx) => {
  if (!featureEnabled("campaigns")) throw new FouladError("forbidden", "This feature is not enabled", { reason: "feature_disabled", feature: "campaigns" })
  const r = await confirmOccurrence(req.scope, req.params.id, b, ctx!.actor.id)
  const campaigns = r.changed ? await onOccurrenceChanged(req.scope, r.occurrence.id, ctx!.actor.id) : { reverted: 0 }
  await audit(req.scope, ctx!.actor, null, "admin.calendar.occurrence.confirm", "write", { id: req.params.id, ...b }, { previous: r.previous, changed: r.changed, campaigns_reverted: campaigns.reverted })
  return { occurrence: r.occurrence, previous: r.previous, changed: r.changed, campaigns_reverted_to_draft: campaigns.reverted }
})
