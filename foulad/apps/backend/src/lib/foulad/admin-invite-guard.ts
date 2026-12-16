import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"

/**
 * POST /admin/invites/accept: the account's email is the INVITATION's email (provider identity linking policy, ADR
 * 0017). Medusa's accept workflow uses `input.user.email ?? invite.email`, so without this an invitee could choose any
 * address and get an operator-trusted account for it. A different email is refused (400); a missing one is set to the
 * invitation's. The token itself is validated again by Medusa's workflow; an invalid token passes through untouched
 * so Medusa answers it as before.
 */
export async function adminInviteEmailGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  try {
    const token = String((req.query as any)?.token ?? "")
    if (!token) return next()
    let invite: any
    try { invite = await (req.scope.resolve(Modules.USER) as any).validateInviteToken(token) } catch { return next() }
    const expected = String(invite?.email ?? "").trim().toLowerCase()
    if (!expected) return next()
    const body: any = (req as any).body ?? {}
    const given = body.email === undefined || body.email === null ? null : String(body.email).trim().toLowerCase()
    if (given !== null && given !== expected) {
      res.status(400).json({ type: "invalid_data", message: "The email must be the invitation's email." })
      return
    }
    ;(req as any).body = { ...body, email: invite.email }
    if ((req as any).validatedBody) (req as any).validatedBody = { ...(req as any).validatedBody, email: invite.email }
    next()
  } catch (e) {
    next(e)
  }
}
