import { appRoute } from "../../../../../_route"
import { audit } from "../../../../../../../../lib/foulad/admin-audit"
import { endActAsGrantsForUser } from "../../../../../../../../lib/foulad/act-as-end"
import { FouladError } from "../../../../../../../../lib/foulad/errors"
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
  let failed = false
  let pushDisabled = 0
  let grantsEnded = 0
  try { pushDisabled = await disablePushForUser(req.scope, req.params.id, [], { strict: true }) } catch { failed = true }
  try { grantsEnded = await endActAsGrantsForUser(req.scope, req.params.id, ctx!.actor.id, "sessions_revoked", { strict: true }) } catch { failed = true }
  const result = { user_id: req.params.id, revoked: live.length, push_unregistered: pushDisabled, act_as_grants_ended: grantsEnded }
  await audit(req.scope, ctx!.actor, null, "admin.sessions.revoke", "sensitive", { user_id: req.params.id }, failed ? { ...result, cleanup_failed: true } : result)
  // Stable, retryable answer: never the raw driver error (its message can echo a device token).
  if (failed) throw new FouladError("unavailable", "Sessions were revoked but some cleanup (push tokens or Act as Business grants) did not finish. Retry the request.", { reason: "session_cleanup_incomplete", retryable: true })
  return result
})
