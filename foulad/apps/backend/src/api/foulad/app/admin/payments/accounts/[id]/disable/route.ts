import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { auditLiveAccountChange } from "../../../../../../../../lib/foulad/live-payments"
import { adminDisableAccount } from "../../../../../../../../lib/foulad/merchant-payments"

/** POST /sedra/app/admin/payments/accounts/:id/disable — super admin: disables a merchant payment account (never blocked by the live gates; idempotent). Body { confirmed: true, reason }. The audit row is written first; if that fails, nothing changes. */
export const POST = appRoute({ superAdmin: true, limit: 20, body: z.object({ confirmed: z.literal(true), reason: z.string().min(3).max(500) }).strict() }, async (req, b, ctx) => {
  const r = await adminDisableAccount(req.scope, req.params.id, `${ctx!.actor.type}:${ctx!.actor.id}`, b.reason, auditLiveAccountChange(req.scope, ctx!.actor, "disable", req.params.id, b.reason))
  return { account: r.account, changed: !(r as any).already_disabled }
})
