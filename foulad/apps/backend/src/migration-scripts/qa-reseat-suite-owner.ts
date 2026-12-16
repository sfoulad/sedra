import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../modules/tenant"
import { insertMigrationAudit, type AuditInserter } from "../lib/foulad/migration-audit"
import { hashId } from "../lib/foulad/qa-metrics-audit"
import { isPermanentQaBusiness } from "../lib/foulad/qa-scope"

/**
 * One-time recovery after the 2026-11-30 22:22Z QA incident (owner authority 2026-11-30: "restore the required QA
 * owner memberships on qa-shop and qa-market; do not restore platform-admin privileges").
 *
 * A production regression check deleted the suite identity superadmin@foulad-os.test; the next sign-in created a new,
 * empty account. This seats that (new) account as OWNER of the permanent QA businesses qa-shop and qa-market only.
 * - Only those two handles, and only while each is a flagged permanent QA business (isPermanentQaBusiness).
 * - Only the exact reserved test identity; never any other user. No platform-admin row is created or changed.
 * - Idempotent: an existing live seat is left alone. One audit row per seat created.
 * - Logs handles, outcomes and 12-character hashes only. Never fails a deploy.
 */
export const SUITE_IDENTITY = "superadmin@foulad-os.test"
export const TARGET_HANDLES = ["qa-shop", "qa-market"] as const
const ACTOR_ID = "migration:qa-reseat-suite-owner"

type Outcome = { handle: string; outcome: "seated" | "already_seated" | "not_found" | "refused"; reason?: string; tenant_hash?: string }

export async function reseatSuiteOwner(container: any, opts: { insertAudit?: AuditInserter } = {}) {
  const tenants = container.resolve(TENANT_MODULE)
  const users = container.resolve(Modules.USER)
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const insertAudit = opts.insertAudit ?? insertMigrationAudit
  const found = (await users.listUsers({ email: SUITE_IDENTITY }, { take: 2, select: ["id", "email"] })).filter((u: any) => u.email === SUITE_IDENTITY)
  if (found.length !== 1) return { user: found.length ? "ambiguous" : "not_found", results: [] as Outcome[] }
  const user = found[0]
  const results: Outcome[] = []
  for (const handle of TARGET_HANDLES) {
    try {
      const [t] = await tenants.listTenants({ handle }, { take: 1 })
      if (!t) { results.push({ handle, outcome: "not_found" }); continue }
      const tenant_hash = hashId(t.id)
      if (!isPermanentQaBusiness(t)) { results.push({ handle, outcome: "refused", reason: "not_permanent_qa", tenant_hash }); continue }
      const [seat] = await tenants.listTenantMembers({ tenant_id: t.id, actor_type: "user", actor_id: user.id }, { take: 1 })
      if (seat) { results.push({ handle, outcome: "already_seated", tenant_hash }); continue }
      await tenants.createTenantMembers({ tenant_id: t.id, actor_type: "user", actor_id: user.id, role: "owner" })
      await pg.transaction((trx: any) => insertAudit(trx, {
        actor_id: ACTOR_ID, tenant_id: t.id, capability: "admin.users.memberships", action_class: "sensitive", channel: "migration",
        input_redacted: { role: "owner", identity: "qa_suite_identity", reason: "qa_incident_2026-11-30_recovery" },
        result_summary: { tenant_id: t.id, handle, user_id: user.id, platform_admin_changed: false },
      }))
      results.push({ handle, outcome: "seated", tenant_hash })
    } catch (e: any) {
      results.push({ handle, outcome: "refused", reason: `error:${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}` })
    }
  }
  return { user: hashId(user.id), results }
}

export default async function qaReseatSuiteOwner({ container }: { container: MedusaContainer }) {
  let log: any = console
  try {
    log = container.resolve("logger")
    const r = await reseatSuiteOwner(container)
    log.info(`[sedra] QA suite owner re-seat (qa-shop, qa-market; no platform admin): ${JSON.stringify(r)}`)
  } catch (e: any) {
    try { log.warn(`[sedra] QA suite owner re-seat NOT applied: ${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}`) } catch {}
  }
}
