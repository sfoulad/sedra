import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../modules/tenant"
import { APP_ACCESS_MODULE } from "../modules/app-access"
import { disablePushForSessions } from "../lib/foulad/push-devices"
import { isProduction, isSeedEmail, isTestEmail } from "../lib/foulad/test-accounts"
import { isTestBusiness } from "../lib/foulad/test-business"
import { isPermanentQaBusiness } from "../lib/foulad/qa-scope"

/**
 * One-time production hardening (owner request, 2026-11-29). Production only; idempotent; never blocks startup.
 * 1. Test and seeded accounts lose platform administrator rights.
 * 2. Seeded password logins (Medusa email/password) of test accounts are removed.
 * 3. Developer sign-in links on real people's accounts are removed and their developer sessions revoked.
 * 4. Real businesses drop memberships held by test accounts or by revoked/deleted API clients.
 * 5. The existing QA account (QA_OWNER) becomes owner of every PERMANENT QA business (qa-scope.ts; it used to be every
 *    flagged test business, which most likely made it an owner of noqat and arab-backup), replacing its platform-admin
 *    role, so the production regression suites run on test businesses only. No new account is created.
 * Real people, real businesses and their data are not otherwise touched.
 */
/** Existing automated-test account (kept; it is no longer a platform administrator). */
const QA_OWNER = "superadmin@foulad-os.test"

export default async function hardenProductionAccess({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  if (!isProduction()) return
  try {
    const tenants = container.resolve(TENANT_MODULE) as any
    const access = container.resolve(APP_ACCESS_MODULE) as any
    const users = container.resolve(Modules.USER) as any
    const auth = container.resolve(Modules.AUTH) as any

    const allUsers = await users.listUsers({}, { take: 10000, select: ["id", "email"] })
    const emailOf = new Map<string, string>(allUsers.map((u: any) => [u.id, String(u.email ?? "").toLowerCase()]))

    // 1. Platform administrators
    const admins = await tenants.listPlatformAdmins({}, { take: 1000 })
    logger.info(`[sedra] hardening: ${allUsers.length} users, platform admins: ${admins.map((a: any) => emailOf.get(a.user_id) ?? a.user_id).join(", ")}`)
    for (const pa of admins) {
      const email = emailOf.get(pa.user_id)
      if (isSeedEmail(email)) {
        await tenants.deletePlatformAdmins(pa.id)
        logger.info(`[sedra] hardening: removed platform admin ${email}`)
      }
    }

    // 2. Seeded password logins of test accounts
    const pis = await auth.listProviderIdentities({ provider: "emailpass" }, { take: 10000 })
    logger.info(`[sedra] hardening: ${pis.length} password logins, seeded: ${pis.filter((p: any) => isSeedEmail(p.entity_id)).map((p: any) => p.entity_id).join(", ") || "none"}`)
    for (const pi of pis) {
      if (!isSeedEmail(pi.entity_id)) continue
      const email = String(pi.entity_id).toLowerCase()
      // Keep the isolated QA owner of test businesses only (it holds no real-business membership after step 4).
      if (/^owner@midad-store\.demo$/.test(email)) continue
      await auth.deleteAuthIdentities([pi.auth_identity_id])
      logger.info(`[sedra] hardening: removed password login ${email}`)
    }

    // 3. Developer sign-in on real people's accounts
    for (const id of await access.listAppIdentities({ provider: "dev" }, { take: 10000 })) {
      if (isTestEmail(id.email) || isTestEmail(emailOf.get(id.user_id))) continue
      await access.deleteAppIdentities(id.id)
      const sessions = await access.listAppSessions({ user_id: id.user_id, provider: "dev", revoked_at: null }, { take: 1000 })
      for (const s of sessions) await access.updateAppSessions({ id: s.id, revoked_at: new Date() })
      await disablePushForSessions(container, sessions.map((s: any) => s.id))
      logger.info(`[sedra] hardening: removed developer sign-in from ${emailOf.get(id.user_id) ?? id.user_id} (${sessions.length} sessions revoked)`)
    }

    // 4. Real-business memberships of test accounts and dead API clients
    const real = (await tenants.listTenants({}, { take: 1000 })).filter((t: any) => !isTestBusiness(t))
    for (const t of real) {
      for (const m of await tenants.listTenantMembers({ tenant_id: t.id }, { take: 1000 })) {
        let drop = false
        if (m.actor_type === "user") drop = isSeedEmail(emailOf.get(m.actor_id))
        else if (m.actor_type === "api_client") {
          const [c] = await tenants.listApiClients({ id: m.actor_id }, { take: 1 })
          drop = !c || c.status !== "active"
        }
        if (drop) {
          await tenants.deleteTenantMembers(m.id)
          logger.info(`[sedra] hardening: removed ${m.actor_type} ${m.actor_type === "user" ? emailOf.get(m.actor_id) : m.actor_id} from ${t.handle}`)
        }
      }
    }

    // 5. QA owner of test businesses
    const qa = allUsers.find((u: any) => String(u.email ?? "").toLowerCase() === QA_OWNER)
    if (qa) {
      // Permanent QA businesses only (qa-scope.ts): a merely flagged business (noqat and arab-backup were) is never
      // given a QA owner, should this script ever run again.
      for (const t of (await tenants.listTenants({}, { take: 1000 })).filter((x: any) => isPermanentQaBusiness(x))) {
        const [m] = await tenants.listTenantMembers({ tenant_id: t.id, actor_type: "user", actor_id: qa.id }, { take: 1 })
        if (!m) await tenants.createTenantMembers({ tenant_id: t.id, actor_type: "user", actor_id: qa.id, role: "owner" })
        else if (m.role !== "owner" || m.vendor_id) await tenants.updateTenantMembers({ id: m.id, role: "owner", vendor_id: null })
      }
      logger.info(`[sedra] hardening: ${QA_OWNER} owns the test businesses only`)
    }
  } catch (e: any) {
    logger.warn(`[sedra] harden production access: ${e?.message ?? e}`)
  }
}
