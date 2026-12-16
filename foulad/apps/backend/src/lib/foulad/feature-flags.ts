/**
 * Release switches. Owner directive 2026-12-05 (enable by default): every implemented feature is on by default for
 * eligible businesses; unfinished parts are labelled Beta instead of being hidden. Each switch is only an emergency
 * kill switch: `SEDRA_DISABLE_<NAME>=1` turns the feature off for the deployment. The older enable variables
 * (SEDRA_BUSINESS_WORKSPACE, SEDRA_LIVING_OFFICE, SEDRA_CAMPAIGNS, SEDRA_LIVING_WORKFORCE, SEDRA_ERP_SYNC) are ignored.
 * - business_workspace: Business Workspace capabilities (memory.*), the memory scopes and the housekeeping job.
 * - living_office: Living Office capabilities (office.*), its commerce-event subscriber and lifecycle job. Served while
 *   the automatic platform build gate passes (native-ai/control.ts officeActivated).
 * - campaigns: Commerce Calendar and campaigns (calendar.*, campaigns.*), their routes, the storefront overlay and job.
 * - living_workforce: Living Workforce engine (workforce.*, its job and subscriber). Each skill still runs only after a
 *   manager of the business enables it: that is the merchant's choice, not a platform gate.
 * - erp_sync: Core to ERP financial event outbox (ADR 0021) and accounting.*. Real merchants are eligible by plan and
 *   country (lib/foulad/erp/outbox.ts erpEligible); automatic provisioning has its own switch SEDRA_DISABLE_ERP_AUTO_PROVISION.
 * - policy_gate: Business policy enforcement gate (lib/foulad/business-policy-gate.ts). On by default, but it only acts where
 *   an active business policy applies to the capability; a business can also be switched out by a platform administrator
 *   (setting policy_gate_disabled, POST /sedra/app/admin/policy-gate).
 * Feature access is still decided by authentication, tenant isolation, roles, plan entitlements and spend ceilings.
 */
export type FeatureFlag = "business_workspace" | "living_office" | "campaigns" | "living_workforce" | "erp_sync" | "policy_gate"

const ENV: Record<FeatureFlag, string> = { business_workspace: "SEDRA_DISABLE_BUSINESS_WORKSPACE", living_office: "SEDRA_DISABLE_LIVING_OFFICE", campaigns: "SEDRA_DISABLE_CAMPAIGNS", living_workforce: "SEDRA_DISABLE_LIVING_WORKFORCE", erp_sync: "SEDRA_DISABLE_ERP_SYNC", policy_gate: "SEDRA_DISABLE_POLICY_GATE" }

/** On unless its kill switch is set (`SEDRA_DISABLE_<NAME>=1|true|on|yes`). */
export function featureEnabled(f: FeatureFlag, env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(1|true|on|yes)$/i.test(String(env[ENV[f]] ?? "").trim())
}

export const featureEnv = (f: FeatureFlag) => ENV[f]

/** Every release switch, in declaration order (the production capability registry lists them from here). */
export const FEATURE_FLAGS = Object.keys(ENV) as FeatureFlag[]
