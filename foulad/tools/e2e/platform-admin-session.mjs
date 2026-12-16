/**
 * The seeded test platform administrator (CI).
 *
 * CI runs the server with NODE_ENV=production, where developer sign-in is never a platform administrator. The seed
 * step runs foulad/apps/backend/src/scripts/ci-platform-admin-session.ts, which issues an ordinary app session for the
 * configured superadmin and writes it to the secrets file as `platform_admin_session`. Suites call
 * seededPlatformAdmin() first and fall back to developer sign-in when it returns null (local runs without the script).
 *
 * The access token lives 30 minutes, so each run exchanges the refresh token once through the normal refresh
 * endpoint (rotation) and writes the rotated token back to the secrets file, so the next suite (or a re-run) can do the
 * same. Token values are never printed.
 */
import fs from "fs"

let cached = null

export async function seededPlatformAdmin(base, secretsPath, expectedEmail) {
  if (cached) return cached
  if (!secretsPath || !fs.existsSync(secretsPath)) return null
  const S = JSON.parse(fs.readFileSync(secretsPath, "utf8"))
  const s = S.platform_admin_session
  if (!s?.refresh_token) return null
  if (expectedEmail && s.email !== String(expectedEmail).toLowerCase()) throw new Error(`seeded platform admin is ${s.email}, expected ${expectedEmail}`)
  let r
  for (let i = 0; i < 8; i++) {
    r = await fetch(base + "/sedra/app/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: s.refresh_token }) })
    if (r.status !== 429) break
    await new Promise((res) => setTimeout(res, 10_000))
  }
  const json = await r.json().catch(() => null)
  if (r.status !== 200 || !json?.access_token) throw new Error(`seeded platform-admin session refresh failed: ${r.status} ${json?.error?.code ?? ""} (re-run ci-platform-admin-session.ts)`)
  const fresh = JSON.parse(fs.readFileSync(secretsPath, "utf8"))
  fresh.platform_admin_session = { ...s, access_token: json.access_token, refresh_token: json.refresh_token }
  fs.writeFileSync(secretsPath, JSON.stringify(fresh, null, 2), { mode: 0o600 })
  cached = { access_token: json.access_token, refresh_token: json.refresh_token, token_type: "Bearer", seeded: true }
  return cached
}
