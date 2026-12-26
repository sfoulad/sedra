import { z } from "zod"
import { appRoute } from "../../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../../lib/foulad/tenant-access"
import { FouladError } from "../../../../../../../lib/foulad/errors"
import { hasPermission } from "../../../../../../../lib/foulad/permissions"
import { businessCustomer, CUSTOMER_CHANGE_REASONS, updateRelationship } from "../../../../../../../lib/foulad/customers"

/** GET /sedra/app/businesses/{tenant}/customers/{id} — one related customer: this business's orders, reservations, notes, consent. 404 if unrelated. */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id)
  return businessCustomer(req.scope, ctx!.actor, t.id, String(req.params.id))
})

/** PATCH (or POST) /sedra/app/businesses/{tenant}/customers/{id} — merchant-only relationship data (permission customers.manage, default manager; notes: customers.notes; audited). Staff can only withdraw marketing consent (marketing_consent: false) or block, each with a reason code; giving consent is the customer's own action. */
const update = appRoute({ limit: 60, body: z.object({
  notes: z.string().max(4000).nullable().optional(), marketing_consent: z.literal(false).optional(), reason: z.enum(CUSTOMER_CHANGE_REASONS).optional(),
  communication_preferences: z.object({ email: z.literal(false).optional(), sms: z.literal(false).optional(), whatsapp: z.literal(false).optional(), push: z.literal(false).optional() }).strict().optional(), status: z.enum(["active", "blocked"]).optional(),
}).strict() }, async (req, b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id)
  // Notes have their own permission; every other field needs customers.manage.
  const { notes, ...rest } = b
  const needed = [...(notes !== undefined ? ["customers.notes" as const] : []), ...(Object.keys(rest).length || notes === undefined ? ["customers.manage" as const] : [])]
  for (const permission of needed) if (!hasPermission(ctx!.actor, t, permission)) throw new FouladError("forbidden", "You do not have permission to manage customer records", { reason: "permission_required", permission })
  return updateRelationship(req.scope, ctx!.actor, t.id, String(req.params.id), b)
})
export const PATCH = update
export const POST = update
