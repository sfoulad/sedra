import { appRoute } from "../../../../../_route"
import { FouladError } from "../../../../../../../../lib/foulad/errors"
import { audit } from "../../../../../../../../lib/foulad/admin-audit"
import { disablePushForUser } from "../../../../../../../../lib/foulad/push-devices"
import { APP_ACCESS_MODULE } from "../../../../../../../../modules/app-access"

/** POST /sedra/app/admin/users/:id/sessions/revoke — sign the person out on every device (audited). */
export const POST = appRoute({ superAdmin: true, limit: 20 }, async (req, _b, ctx) => {
  const access = (req.scope as any).resolve(APP_ACCESS_MODULE)
  const live = await access.listAppSessions({ user_id: req.params.id, revoked_at: null }, { take: 500 })
  const now = new Date()
  if (live.length) await access.updateAppSessions(live.map((x: any) => ({ id: x.id, revoked_at: now })))
  // Account recovery must not silently leave a device receiving pushes: a failure is audited and surfaced so the
  // administrator retries (sessions are already revoked, the retry only finishes the push tokens).
  let pushFailed: unknown = null
  let pushDisabled = 0
  try { pushDisabled = await disablePushForUser(req.scope, req.params.id, [], { strict: true }) } catch (e) { pushFailed = e }
  const result = { user_id: req.params.id, revoked: live.length, push_unregistered: pushDisabled }
  await audit(req.scope, ctx!.actor, null, "admin.sessions.revoke", "sensitive", { user_id: req.params.id }, pushFailed ? { ...result, push_unregister_failed: true } : result)
  // Stable, retryable answer: never the raw driver error (its message can echo a device token).
  if (pushFailed) throw new FouladError("unavailable", "Sessions were revoked but some push tokens could not be unregistered. Retry the request.", { reason: "session_cleanup_incomplete", retryable: true })
  return result
})
