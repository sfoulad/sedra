import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { auditLiveAccountChange } from "../../../../../../../../lib/foulad/live-payments"
import { adminEnableLiveAccount } from "../../../../../../../../lib/foulad/merchant-payments"

/** POST /sedra/app/admin/payments/accounts/:id/enable — super admin: enables a verified LIVE merchant payment account (allowlisted business, cap configured; idempotent). Body { confirmed: true, reason }. The audit row is written first; if that fails, nothing changes. */
export const POST = appRoute({ superAdmin: true, limit: 20, body: z.object({ confirmed: z.literal(true), reason: z.string().min(3).max(500) }).strict() }, async (req, b, ctx) => {
  const r = await adminEnableLiveAccount(req.scope, req.params.id, `${ctx!.actor.type}:${ctx!.actor.id}`, b.reason, auditLiveAccountChange(req.scope, ctx!.actor, "enable", req.params.id, b.reason))
  return { account: r.account, changed: !(r as any).already_enabled }
})
