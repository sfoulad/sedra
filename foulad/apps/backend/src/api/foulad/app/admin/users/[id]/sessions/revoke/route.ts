import { appRoute } from "../../../../../_route"
import { audit } from "../../../../../../../../lib/foulad/admin-audit"
import { endActAsGrantsForUser } from "../../../../../../../../lib/foulad/act-as-end"
import { disablePushForUser } from "../../../../../../../../lib/foulad/push-devices"
import { APP_ACCESS_MODULE } from "../../../../../../../../modules/app-access"

/** POST /sedra/app/admin/users/:id/sessions/revoke — sign the person out on every device (audited). */
export const POST = appRoute({ superAdmin: true, limit: 20 }, async (req, _b, ctx) => {
  const access = (req.scope as any).resolve(APP_ACCESS_MODULE)
  const live = await access.listAppSessions({ user_id: req.params.id, revoked_at: null }, { take: 500 })
  const now = new Date()
  if (live.length) await access.updateAppSessions(live.map((x: any) => ({ id: x.id, revoked_at: now })))
  // Account recovery must not silently leave a device receiving pushes or an Act as Business grant open: a failure is
  // audited and surfaced so the administrator retries (sessions are already revoked; the retry only finishes the rest).
  let failed: unknown = null
  let pushDisabled = 0
  let grantsEnded = 0
  try { pushDisabled = await disablePushForUser(req.scope, req.params.id, [], { strict: true }) } catch (e) { failed = e }
  try { grantsEnded = await endActAsGrantsForUser(req.scope, req.params.id, ctx!.actor.id, "sessions_revoked", { strict: true }) } catch (e) { failed = failed ?? e }
  const result = { user_id: req.params.id, revoked: live.length, push_unregistered: pushDisabled }
  await audit(req.scope, ctx!.actor, null, "admin.sessions.revoke", "sensitive", { user_id: req.params.id }, failed ? { ...result, grants_ended: grantsEnded, cleanup_failed: true } : result)
  if (failed) throw failed
  return result
})
