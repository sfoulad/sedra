import { APP_ACCESS_MODULE } from "../../modules/app-access"

/**
 * Push tokens follow the session that registered them (foulad_push_device.session_id). A revoked or expired session
 * must never keep receiving private merchant notifications, so tokens are unregistered when sessions are revoked
 * (disablePushForSessions / disablePushForUser, called by every revoke path) and refused again at send time
 * (pushDevicesFor), which also covers any revoke path added later. Rows registered before the column existed have no
 * session_id and stay until their user signs out everywhere or the token is unregistered or rejected by APNs.
 * Never throws: failing to unregister must not block a sign-out.
 */
type C = any

export async function disablePushForSessions(c: C, sessionIds: string[]) {
  const ids = [...new Set(sessionIds)].filter(Boolean)
  if (!ids.length) return 0
  try {
    const access = c.resolve(APP_ACCESS_MODULE)
    const rows = await access.listPushDevices({ session_id: ids, enabled: true }, { take: 500 })
    if (rows.length) await access.updatePushDevices(rows.map((d: any) => ({ id: d.id, enabled: false })))
    return rows.length
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] push unregister for revoked sessions failed: ${e?.message ?? e}`) } catch { /* no logger */ }
    return 0
  }
}

/** Sign-out everywhere and administrator revokes: every token of the person, including rows with no session link. */
export async function disablePushForUser(c: C, userId: string, except: string[] = []) {
  try {
    const access = c.resolve(APP_ACCESS_MODULE)
    const rows = (await access.listPushDevices({ user_id: userId, enabled: true }, { take: 500 })).filter((d: any) => !except.includes(d.session_id))
    if (rows.length) await access.updatePushDevices(rows.map((d: any) => ({ id: d.id, enabled: false })))
    return rows.length
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] push unregister for user failed: ${e?.message ?? e}`) } catch { /* no logger */ }
    return 0
  }
}

/** Enabled devices of these users whose session is still live. Devices of a revoked or expired session are disabled on the way. */
export async function pushDevicesFor(c: C, userIds: string[]) {
  const access = c.resolve(APP_ACCESS_MODULE)
  const devices = await access.listPushDevices({ user_id: userIds, enabled: true }, { take: 500 })
  const sids = [...new Set<string>(devices.map((d: any) => d.session_id).filter(Boolean))]
  if (!sids.length) return devices
  const live = new Set<string>((await access.listAppSessions({ id: sids }, { take: sids.length })).filter((s: any) => !s.revoked_at && new Date(s.expires_at).getTime() > Date.now()).map((s: any) => s.id))
  const dead = devices.filter((d: any) => d.session_id && !live.has(d.session_id))
  if (dead.length) await access.updatePushDevices(dead.map((d: any) => ({ id: d.id, enabled: false }))).catch(() => undefined)
  return devices.filter((d: any) => !d.session_id || live.has(d.session_id))
}
