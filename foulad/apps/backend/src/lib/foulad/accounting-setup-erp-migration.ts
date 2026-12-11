import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { erpGatewayConfig, erpReport, ERP_NOT_READY } from "./erp/client"
import { localDate } from "./erp/events"

/**
 * ERP migration readiness for accounting setup (docs/contracts/accounting-setup-readiness.md, section "ERP migration readiness").
 *
 * Authority, strongest first. ERP's own migration state per ledger/site is the permanent authority; the operator attestation
 * SEDRA_ERP_MIGRATION_CONFIRMED is only a temporary fail-closed safeguard and can NEVER override an ERP answer:
 *  1. Core's own outbox: a pending or failed event of this business whose last error is ERP's `migration_not_ready`
 *     (Core's retry reason `erp_not_ready`) => not_ready, whatever the attestation says.
 *  2. ERP's read-only `readiness` report for this business's ledger (sedra_erp.api.report {report:"readiness"}, ERP #72):
 *     `{capability: {ready, missing[]}}`. Any capability not ready => not_ready (with the capability names); an unreadable or
 *     malformed answer => failed. An ERP answer of ready is trusted only as far as it goes: it covers the capabilities ERP registers.
 *  3. Only when ERP cannot be asked (no ledger yet, or no gateway configured) the attestation decides: an explicit 1/true/on/yes
 *     reads ready, `failed` reads failed, anything else not_ready.
 */
export type ErpMigrationState = "ready" | "not_ready" | "failed"
export type ErpMigration = { state: ErpMigrationState; source: "outbox" | "erp" | "attestation" | "none"; capabilities_not_ready: string[] }

export const attestationOf = (env: NodeJS.ProcessEnv = process.env): ErpMigrationState => {
  const v = String(env.SEDRA_ERP_MIGRATION_CONFIRMED ?? "").trim().toLowerCase()
  return /^(1|true|on|yes)$/.test(v) ? "ready" : v === "failed" ? "failed" : "not_ready"
}

export type ErpMigrationDeps = { report?: typeof erpReport; gateway?: typeof erpGatewayConfig }

/** Pure reading of ERP's readiness report: `{capability: {ready: boolean, missing?: string[]}}`. */
export function readReadinessReport(rep: unknown): { state: ErpMigrationState; capabilities_not_ready: string[] } {
  const r = (rep as any)?.readiness
  if (!r || typeof r !== "object" || Array.isArray(r)) return { state: "failed", capabilities_not_ready: [] }
  const names = Object.keys(r)
  if (!names.length || names.some((k) => typeof r[k]?.ready !== "boolean")) return { state: "failed", capabilities_not_ready: [] }
  const bad = names.filter((k) => r[k].ready === false).sort()
  return bad.length ? { state: "not_ready", capabilities_not_ready: bad } : { state: "ready", capabilities_not_ready: [] }
}

export async function erpMigrationOf(c: any, tenantId: string, ledger: { erp_business_id?: string | null; state?: string | null } | null, env: NodeJS.ProcessEnv = process.env, deps: ErpMigrationDeps = {}): Promise<ErpMigration> {
  try {
    const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
      `select 1 from foulad_erp_outbox where tenant_id = ? and deleted_at is null and status in ('pending','failed') and (last_error_reason = ? or last_error_reason like '%migration_not_ready%') limit 1`,
      [tenantId, ERP_NOT_READY]
    )
    if (rows.length) return { state: "not_ready", source: "outbox", capabilities_not_ready: [] }
  } catch {
    return { state: "failed", source: "none", capabilities_not_ready: [] }
  }
  const cfg = (deps.gateway ?? erpGatewayConfig)(env as any)
  if (ledger?.erp_business_id && ledger.state === "ready" && cfg) {
    let res: any
    try { res = await (deps.report ?? erpReport)(cfg, ledger.erp_business_id, { report: "readiness", to_date: localDate(new Date()) }) } catch { res = null }
    if (res?.kind === "ok") return { ...readReadinessReport(res.report), source: "erp" }
    return { state: "failed", source: "erp", capabilities_not_ready: [] }
  }
  return { state: attestationOf(env), source: attestationOf(env) === "not_ready" && !String(env.SEDRA_ERP_MIGRATION_CONFIRMED ?? "").trim() ? "none" : "attestation", capabilities_not_ready: [] }
}
