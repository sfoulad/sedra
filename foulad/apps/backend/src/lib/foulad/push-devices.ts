import { APP_ACCESS_MODULE } from "../../modules/app-access"

/**
 * Push tokens follow the session that registered them (foulad_push_device.session_id). A revoked or expired session
 * must never keep receiving private merchant notifications, so tokens are unregistered when sessions are revoked
 * (disablePushForSessions / disablePushForUser, called by every revoke path) and refused again at send time
 * (pushDevicesFor), which also covers any revoke path added later.
 *
 * Fail closed for legacy rows: a device registered before the column existed has no session_id, so nothing can tell
 * whether its person is still signed in. pushDevicesFor therefore treats a null session_id as not eligible and disables
 * the row (it does not depend on the one-off script having run); the one-off migration script
 * (disable-legacy-push-devices) disables the same rows once at deploy so stored state matches. A live app re-binds the
 * token on its next launch or sign-in (POST /push/register records the session), which re-enables it.
 *
 * Failures: unregistering never throws by default (a sign-out must not be blocked by a push-table error) but is always
 * logged with a sanitized reason (error class and code, never the message, which can echo a token). Pass
 * { strict: true } where the caller must know (the administrator's revoke) and the error is rethrown after logging.
 */
type C = any
type Opts = { strict?: boolean }
const MAX_PAGES = 40

/** Error class and code only: driver messages can carry SQL parameters such as a device token. */
export function sanitizedReason(e: any): string {
  const name = typeof e?.name === "string" ? e.name.slice(0, 60) : "Error"
  const code = e?.code !== undefined && /^[\w.-]{1,40}$/.test(String(e.code)) ? `/${e.code}` : ""
  return `${name}${code}`
}

function logFailure(c: C, what: string, e: any) {
  try { c.resolve("logger")?.warn?.(`[sedra] push unregister failed (${what}): ${sanitizedReason(e)}`) } catch { /* no logger */ }
}

export async function disablePushForSessions(c: C, sessionIds: string[], opts: Opts = {}) {
  const ids = [...new Set(sessionIds)].filter(Boolean)
  if (!ids.length) return 0
  try {
    const access = c.resolve(APP_ACCESS_MODULE)
    let total = 0
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await access.listPushDevices({ session_id: ids, enabled: true }, { take: 500 })
      if (!rows.length) break
      await access.updatePushDevices(rows.map((d: any) => ({ id: d.id, enabled: false })))
      total += rows.length
    }
    return total
  } catch (e: any) {
    logFailure(c, "sessions", e)
    if (opts.strict) throw e
    return 0
  }
}

/** Sign-out everywhere and administrator revokes: every token of the person, including rows with no session link. */
export async function disablePushForUser(c: C, userId: string, except: string[] = [], opts: Opts = {}) {
  try {
    const access = c.resolve(APP_ACCESS_MODULE)
    let total = 0
    let skip = 0
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await access.listPushDevices({ user_id: userId, enabled: true }, { take: 500, skip, order: { id: "ASC" } })
      const targets = rows.filter((d: any) => !except.includes(d.session_id))
      if (targets.length) await access.updatePushDevices(targets.map((d: any) => ({ id: d.id, enabled: false })))
      total += targets.length
      skip += rows.length - targets.length // disabled rows leave the enabled list; kept rows stay in it
      if (rows.length < 500) break
    }
    return total
  } catch (e: any) {
    logFailure(c, "user", e)
    if (opts.strict) throw e
    return 0
  }
}

/**
 * Enabled devices of these users that may be sent to: the session that registered the token is live. Devices of a
 * revoked or expired session, and legacy rows with no session link (fail closed, see above), are disabled on the way.
 */
export async function pushDevicesFor(c: C, userIds: string[]) {
  const access = c.resolve(APP_ACCESS_MODULE)
  const devices = await access.listPushDevices({ user_id: userIds, enabled: true }, { take: 500 })
  const sids = [...new Set<string>(devices.map((d: any) => d.session_id).filter(Boolean))]
  const live = new Set<string>(
    sids.length ? (await access.listAppSessions({ id: sids }, { take: sids.length })).filter((s: any) => !s.revoked_at && new Date(s.expires_at).getTime() > Date.now()).map((s: any) => s.id) : []
  )
  const dead = devices.filter((d: any) => !d.session_id || !live.has(d.session_id))
  if (dead.length) await access.updatePushDevices(dead.map((d: any) => ({ id: d.id, enabled: false }))).catch((e: any) => logFailure(c, "send guard", e))
  return devices.filter((d: any) => d.session_id && live.has(d.session_id))
}

/**
 * One-off cleanup used by the migration script: disables every enabled push row that has no session link. Returns how
 * many rows were disabled. Idempotent (a re-registered, session-bound row is not touched).
 */
export async function disableLegacyPushDevices(c: C) {
  const access = c.resolve(APP_ACCESS_MODULE)
  let total = 0
  for (let page = 0; page < 1000; page++) {
    const rows = await access.listPushDevices({ session_id: null, enabled: true }, { take: 500 })
    if (!rows.length) break
    await access.updatePushDevices(rows.map((d: any) => ({ id: d.id, enabled: false })))
    total += rows.length
  }
  return total
}
