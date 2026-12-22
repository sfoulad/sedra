import { z } from "zod"
import { appRoute } from "../../_route"
import { myActiveGrants, startActAs } from "../../../../../lib/foulad/act-as"
import { requireRecentAuth } from "../../../../../lib/foulad/profile"

const Body = z.object({
  tenant_id: z.string().min(1).max(100),
  reason: z.string().trim().min(3).max(300),
  reauth: z.object({ provider: z.string() }).passthrough().optional(),
}).strict()

/**
 * POST /sedra/app/admin/act-as { tenant_id, reason, reauth? } (Beta) — a platform administrator starts a 30 minute,
 * audited grant to work in one business at manager level without becoming a member. Platform context, recent sign-in
 * required (403 recent_auth_required). Starting again returns the active grant with `already: true`. The business's
 * owners are told. Contract: docs/contracts/act-as-business.md.
 */
export const POST = appRoute({ superAdmin: true, limit: 20, body: Body }, async (req, b, ctx) => {
  await requireRecentAuth(req.scope, ctx!.actor, ctx!.sessionId, b.reauth as any)
  return startActAs(req.scope, ctx!.actor, { tenant_id: b.tenant_id, reason: b.reason, session_id: ctx!.sessionId ?? null })
})

/** GET /sedra/app/admin/act-as — my active grants. */
export const GET = appRoute({ superAdmin: true }, async (req, _b, ctx) => ({ grants: await myActiveGrants(req.scope, ctx!.actor) }))
