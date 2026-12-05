/**
 * Release flags for functionality that is not finished: unset means off. With every flag unset an ordinary business
 * sees no new capability, scope or background work (owner's standing rule; living-office-contracts.md §10).
 * - SEDRA_BUSINESS_WORKSPACE: the Business Workspace capabilities (memory.*), the memory:read / memory:write scopes,
 *   and the workspace housekeeping job.
 * - SEDRA_LIVING_OFFICE: the Living Office capabilities (office.*, except the specialist personalisation already on
 *   main), its commerce-event subscriber and lifecycle job. Even when set, a business is served only after its
 *   activation (native-ai/control.ts officeActivated).
 * - SEDRA_CAMPAIGNS: the Commerce Calendar and campaign capabilities (calendar.*, campaigns.*), their app routes, the
 *   campaign overlay in /store/sedra/site and the sedra-campaigns job. No AI cost.
 * - SEDRA_LIVING_WORKFORCE: the Living Workforce engine (workforce.* capabilities, its job and event subscriber). Even
 *   when set, a skill runs for a business only after a manager enables it (workforce.skills.configure).
 * - SEDRA_ERP_SYNC: the Core to ERP financial event outbox (ADR 0021): its subscribers, delivery job and the
 *   accounting.* capabilities. Even when set, only businesses with settings.test_business === true are emitted until
 *   the owner approves real merchants (lib/foulad/erp/outbox.ts erpEligible).
 */
export type FeatureFlag = "business_workspace" | "living_office" | "campaigns" | "living_workforce" | "erp_sync"

const ENV: Record<FeatureFlag, string> = { business_workspace: "SEDRA_BUSINESS_WORKSPACE", living_office: "SEDRA_LIVING_OFFICE", campaigns: "SEDRA_CAMPAIGNS", living_workforce: "SEDRA_LIVING_WORKFORCE", erp_sync: "SEDRA_ERP_SYNC" }

export function featureEnabled(f: FeatureFlag, env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|on|yes)$/i.test(String(env[ENV[f]] ?? "").trim())
}

export const featureEnv = (f: FeatureFlag) => ENV[f]
