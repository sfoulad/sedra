import { z } from "zod"
import { BUSINESS_MEMORY_MODULE } from "../../modules/business-memory"
import { TENANT_MODULE } from "../../modules/tenant"
import type { CapabilityContext } from "./registry"

/**
 * Business policies with enforcement hooks (docs/ai-business-partner.md, section "Policies").
 *
 * A policy is checkable when its rule type maps to facts that an adapter extracts from a capability call (for
 * example promotions.create -> discount percent). memory.policies.check and recommendations use checkPolicies()
 * to report violations. Enforcement in the capability pipeline (blocking assistants) is business-policy-gate.ts.
 * "guideline" policies are advisory text shown in the business brief.
 */
export const RULE_TYPES = {
  max_discount_percent: { label: "Maximum discount (%)", params: z.object({ value: z.number().min(0).max(100) }).strict(), checks: ["promotions.create"] },
  max_discount_amount: { label: "Maximum fixed discount", params: z.object({ value: z.number().min(0), currency_code: z.string().length(3).toLowerCase() }).strict(), checks: ["promotions.create"] },
  min_price: { label: "Minimum price", params: z.object({ value: z.number().min(0), currency_code: z.string().length(3).toLowerCase() }).strict(), checks: ["catalog.prices.bulk_update"] },
  max_price_decrease_percent: { label: "Maximum price decrease (%)", params: z.object({ value: z.number().min(0).max(100) }).strict(), checks: ["catalog.prices.bulk_update"] },
  guideline: { label: "Guideline (advisory)", params: z.object({}).strict(), checks: [] as string[] },
} as const
export type RuleType = keyof typeof RULE_TYPES

export type Facts = {
  discount_percent?: number
  discount_amount?: { value: number; currency_code: string }
  prices?: Array<{ variant_id: string; currency_code: string; old_amount: number | null; new_amount: number }>
}
export type Violation = { policy_id: string; title: string; rule_type: RuleType; enforcement: "block" | "warn"; limit: unknown; actual: unknown; message: string }

type Adapter = (ctx: CapabilityContext, input: any) => Promise<Facts>
const ADAPTERS = new Map<string, Adapter>()
/** Registers how a capability's input maps to checkable facts (installed apps and later domains add their own). */
export function registerPolicyAdapter(capability: string, fn: Adapter) {
  ADAPTERS.set(capability, fn)
}
export const policyCheckedCapabilities = () => [...ADAPTERS.keys()]
/** The adapter that maps a capability's input to checkable facts, or undefined when the capability is not policy-checked. */
export const policyAdapter = (capability: string): Adapter | undefined => ADAPTERS.get(capability)

async function tenantCurrency(ctx: CapabilityContext) {
  const t = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
  return String(t.default_currency_code ?? "bhd").toLowerCase()
}

registerPolicyAdapter("promotions.create", async (ctx, i) =>
  i.type === "percentage" ? { discount_percent: Number(i.value) } : { discount_amount: { value: Number(i.value), currency_code: await tenantCurrency(ctx) } })

registerPolicyAdapter("catalog.prices.bulk_update", async (ctx, i) => {
  // Reuses the capability's own side-effect-free preview (old and new price per variant, tenant-scoped).
  const { getCapability } = require("./registry")
  const prev: any = await getCapability("catalog.prices.bulk_update")?.preview?.(ctx, i)
  return { prices: (prev?.changes ?? []).map((c: any) => ({ variant_id: c.variant_id, currency_code: String(c.currency_code).toLowerCase(), old_amount: c.old_amount, new_amount: Number(c.new_amount) })) }
})

/** Pure evaluation of active policies against facts. */
export function evaluatePolicies(policies: any[], facts: Facts): Violation[] {
  const out: Violation[] = []
  for (const p of policies) {
    const v = Number(p.params?.value)
    const base = { policy_id: p.id, title: p.title, rule_type: p.rule_type as RuleType, enforcement: (p.enforcement ?? "block") as "block" | "warn" }
    if (p.rule_type === "max_discount_percent" && facts.discount_percent !== undefined && facts.discount_percent > v) {
      out.push({ ...base, limit: v, actual: facts.discount_percent, message: `Discount ${facts.discount_percent}% exceeds the business policy maximum of ${v}%` })
    }
    if (p.rule_type === "max_discount_amount" && facts.discount_amount && facts.discount_amount.currency_code === p.params?.currency_code && facts.discount_amount.value > v) {
      out.push({ ...base, limit: { value: v, currency_code: p.params.currency_code }, actual: facts.discount_amount, message: `Discount ${facts.discount_amount.value} ${facts.discount_amount.currency_code.toUpperCase()} exceeds the policy maximum of ${v}` })
    }
    if (p.rule_type === "min_price") {
      for (const c of facts.prices ?? []) if (c.currency_code === p.params?.currency_code && c.new_amount < v) {
        out.push({ ...base, limit: { value: v, currency_code: c.currency_code }, actual: { variant_id: c.variant_id, new_amount: c.new_amount }, message: `New price ${c.new_amount} is below the policy minimum ${v}` })
      }
    }
    if (p.rule_type === "max_price_decrease_percent") {
      for (const c of facts.prices ?? []) {
        if (!c.old_amount || c.new_amount >= c.old_amount) continue
        const pct = Math.round(((c.old_amount - c.new_amount) / c.old_amount) * 10000) / 100
        if (pct > v) out.push({ ...base, limit: v, actual: { variant_id: c.variant_id, decrease_percent: pct }, message: `Price decrease of ${pct}% exceeds the policy maximum of ${v}%` })
      }
    }
  }
  return out
}

/** Most active policies one read returns. The enforcement gate treats a result of this size as possibly truncated (fail closed). */
export const POLICY_READ_CAP = 200

export async function activePolicies(container: any, tenantId: string) {
  return container.resolve(BUSINESS_MEMORY_MODULE).listBusinessPolicies({ tenant_id: tenantId, status: "active" }, { take: POLICY_READ_CAP })
}

/** Checks a capability call against the business's active policies. Returns null when the capability is not checked. */
export async function checkPolicies(ctx: CapabilityContext, capability: string, input: any): Promise<{ violations: Violation[]; facts: Facts } | null> {
  const adapter = ADAPTERS.get(capability)
  if (!adapter || !ctx.tenantId) return null
  const policies = (await activePolicies(ctx.container, ctx.tenantId)).filter((p: any) => (RULE_TYPES as any)[p.rule_type]?.checks.includes(capability))
  if (!policies.length) return { violations: [], facts: {} }
  const facts = await adapter(ctx, input)
  return { violations: evaluatePolicies(policies, facts), facts }
}
