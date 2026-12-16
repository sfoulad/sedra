import fs from "fs"
import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../lib/foulad/app-auth"
import { isTestEmail } from "../lib/foulad/test-accounts"
import { TENANT_MODULE } from "../modules/tenant"

/**
 * Seeded test platform administrator for CI (and local runs that mirror CI).
 *
 *   NODE_ENV=development npx medusa exec ./src/scripts/ci-platform-admin-session.ts      (after seed-demo)
 *
 * CI runs the server with NODE_ENV=production, where developer sign-in sessions are never platform administrators.
 * Instead of a development bypass, this seed-time script creates (or reuses) the configured platform administrator
 * (FOULAD_SUPERADMIN_EMAILS) with the same steps as the configured-superadmin bootstrap in app-auth.ts (user by
 * email, platform-admin row) and issues an ordinary app session for it with issueSession(). No server code changes,
 * no new route, and no sign-in identity: nobody can sign in as this account through any provider; the session is a
 * regular row the server validates like any other, issued by someone with direct database access at seed time.
 *
 * The tokens go only into the seed secrets file (FOULAD_SEED_OUTPUT, mode 0600) as `platform_admin_session`.
 * The administrator is also made an owner of every test business, as on production. They are never printed. The acceptance suites prefer this session and fall back to developer sign-in.
 *
 * Refuses to run in a production runtime: any RAILWAY_* variable, NODE_ENV other than development/test (set it
 * explicitly), a superadmin address outside the reserved test domains, or a database that is not on this machine.
 */
export const SESSION_PROVIDER = "ci_seed"

export function refusal(env: NodeJS.ProcessEnv = process.env): string | null {
  const railway = Object.keys(env).filter((k) => k.startsWith("RAILWAY_"))
  if (railway.length) return `RAILWAY_* variables are present (${railway.join(", ")}); this script never runs on Railway`
  if (!["development", "test"].includes(String(env.NODE_ENV))) return `NODE_ENV is ${env.NODE_ENV ?? "(unset)"}; set it to development or test explicitly`
  const emails = (env.FOULAD_SUPERADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  if (emails.length !== 1) return "FOULAD_SUPERADMIN_EMAILS must name exactly one address"
  if (!isTestEmail(emails[0])) return "FOULAD_SUPERADMIN_EMAILS must be a reserved test address (*.test, *.example, example.com, ...)"
  let host = ""
  try { host = new URL(String(env.DATABASE_URL)).hostname } catch { return "DATABASE_URL is not a URL" }
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) return "DATABASE_URL is not a database on this machine"
  return null
}

export default async function ciPlatformAdminSession({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const why = refusal()
  if (why) throw new Error(`Refusing to issue a seeded platform-admin session: ${why}`)
  const email = String(process.env.FOULAD_SUPERADMIN_EMAILS).trim().toLowerCase()
  const out = process.env.FOULAD_SEED_OUTPUT || ".seed-secrets.json"

  // Same steps as the configured-superadmin bootstrap in userForIdentity(): reuse or create the user for this
  // address, then grant platform administration from configuration (never from client input).
  const users: any = container.resolve(Modules.USER)
  let [user] = await users.listUsers({ email }, { take: 1 })
  if (!user) {
    // An operator-assigned address (this CI script): marked proven, since the seeded session below would otherwise make
    // the account look created by a sign-in (provider identity linking policy, ADR 0017).
    const { result } = await createUsersWorkflow(container).run({ input: { users: [{ email, first_name: "CI", last_name: "Platform Admin", metadata: { sedra_email_proven: email } }] } as any })
    user = result[0]
  }
  const tenants: any = container.resolve(TENANT_MODULE)
  if (!(await tenants.listPlatformAdmins({ user_id: user.id })).length) await tenants.createPlatformAdmins({ user_id: user.id })
  // Mirror production, where this test operator is an owner of the test businesses: merchant routes never run in the
  // platform context (P0 2026-12-05), so a platform role alone opens no merchant workspace. Test businesses only.
  const testTenants = (await tenants.listTenants({}, { take: 1000 })).filter((t: any) => t.settings?.test_business === true)
  for (const t of testTenants) {
    const seated = await tenants.listTenantMembers({ tenant_id: t.id, actor_type: "user", actor_id: user.id })
    if (!seated.length) await tenants.createTenantMembers({ tenant_id: t.id, actor_type: "user", actor_id: user.id, role: "owner" })
  }
  const tokens = await issueSession(container, user.id, SESSION_PROVIDER, "ci-seeded-platform-admin")

  const secrets: Record<string, any> = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : {}
  secrets.platform_admin_session = { email, user_id: user.id, access_token: tokens.access_token, refresh_token: tokens.refresh_token, issued_at: new Date().toISOString() }
  fs.writeFileSync(out, JSON.stringify(secrets, null, 2), { mode: 0o600 })
  fs.chmodSync(out, 0o600)
  logger.info(`Seeded platform-admin session for ${email} written to ${out} (platform_admin_session; tokens not shown)`)
}
