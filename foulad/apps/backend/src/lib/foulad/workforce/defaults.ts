import { ContainerRegistrationKeys, generateEntityId } from "@medusajs/framework/utils"
import { BUSINESS_MEMORY_MODULE } from "../../../modules/business-memory"
import { TENANT_MODULE } from "../../../modules/tenant"
import { getCapability } from "../registry"
import "./index"
import { dbNow, getSkill, listSkills, nextSlot, tenantInfo, workforceEnabled } from "./engine"
import { resolveParams } from "./params"
import type { Params, SkillDef } from "./types"

/**
 * The one default skill configuration of the Living Workforce (owner decision 2026-12-03): the same for every business
 * (Midad, Sedra Marketplace, Foulad Store, qa-shop and every future business), defined here in code and versioned, so
 * no owner has to turn the same skills on business by business. Docs: foulad/docs/living-workforce-engine.md, "Default
 * skill configuration".
 *
 * How the effective configuration is resolved: the engine never falls back to this table. It reads the stored
 * `foulad_workforce_skill` row only (tick, wake, run, list), exactly as before. The defaults are MATERIALISED into
 * stored rows, once per business and skill: at creation (provisionTenant) and by the idempotent platform-admin action
 * (POST /sedra/app/admin/workforce/defaults). A stored row is therefore always the truth, a manager's "off" is an
 * ordinary row that is never overwritten, and changing this table later changes nothing for any existing row.
 *
 * Classification (every registered skill MUST be listed here; an unlisted skill is never switched on):
 * - safe: internal and deterministic, reads the business's own data, creates tasks or alerts only for the business's
 *   own managers and owners (never vendor seats), no money, no customer contact, no external action, no AI spend.
 *   Default on.
 * - sensitive: moves money, contacts customers or takes an external action. Default off ("off") or, only where the
 *   skill already routes the action through an approval the pipeline enforces, on in propose-for-approval mode
 *   ("propose_only"). Nothing is sensitive today (wave 1 and D12 skills never contact customers or move money:
 *   assertLeastPrivilege forbids sensitive capabilities, so a skill can only prepare tasks for people).
 */
export const WORKFORCE_DEFAULTS_VERSION = 1
/** The source recorded on a stored setting (foulad_workforce_skill.updated_by) and in the audit rows. */
export const defaultSource = (version: number = WORKFORCE_DEFAULTS_VERSION) => `default v${version}`
export const isDefaultSource = (updatedBy: unknown) => typeof updatedBy === "string" && /^default v\d+$/.test(updatedBy)

export type DefaultMode = "on" | "propose_only" | "off"
export type SkillClassification = "safe" | "sensitive"
export type DefaultEntry = {
  skill_key: string
  classification: SkillClassification
  default: DefaultMode
  /** Why it is classified and defaulted this way (shown in the docs and the PR). */
  reason: string
  /** Optional parameter overrides, validated with the skill's own schema; absent = the skill's own defaults. */
  params?: Record<string, number | boolean | string>
}

/** Capabilities a safe skill may call besides reads: creating a task (assignment) or recording a recommendation for the business's own people (a person accepts or declines; nothing is executed). */
export const SAFE_INTERNAL_WRITES = ["memory.assignments.save", "memory.recommendations.propose"] as const

const INTERNAL = "Internal and deterministic; notifies only the business's managers and owners; no customer contact, no money, no AI spend."

export const WORKFORCE_DEFAULT_SKILLS: DefaultEntry[] = [
  { skill_key: "inventory.stock_watch", classification: "safe", default: "on", reason: `Reads stock levels; adds a restock task for the team. ${INTERNAL}` },
  { skill_key: "sales.preparation_watch", classification: "safe", default: "on", reason: `Reads orders; flags late preparation and adds a task. ${INTERNAL}` },
  { skill_key: "finance.unpaid_followup", classification: "safe", default: "on", reason: `Reads transactions; tells the team an order is unpaid and adds a task. It never records money (payments.record stays a person's act) and sends no customer reminder. ${INTERNAL}` },
  { skill_key: "manager.approvals_watch", classification: "safe", default: "on", reason: `Reads pending approvals and reminds the owners; it never decides one. ${INTERNAL}` },
  { skill_key: "manager.daily_briefing", classification: "safe", default: "on", reason: `Reads the daily briefing report and sends it to the managers and owners. The optional AI step (ai_assist) stays off, so there is no AI credit spend. ${INTERNAL}` },
  { skill_key: "manager.large_order_review", classification: "safe", default: "on", reason: `Reads orders; tells the managers and owners about a large one. ${INTERNAL}` },
  { skill_key: "manager.team_watch", classification: "safe", default: "on", reason: `Reads specialist performance and tasks; tells the managers and owners about failing checks, missed targets and blocked or overdue tasks. It never retries, cancels or reassigns. ${INTERNAL}` },
  { skill_key: "manager.objective_pace_watch", classification: "safe", default: "on", reason: `Reads objective progress; tells the owners an objective is behind its pace and records a recommendation for a person to accept or decline. ${INTERNAL}` },
  { skill_key: "manager.sales_anomaly_watch", classification: "safe", default: "on", reason: `Reads the sales summary; tells the owners of an unusually low or high sales day and records a recommendation. Silent without enough history. ${INTERNAL}` },
  { skill_key: "manager.financial_health_watch", classification: "safe", default: "on", reason: `Reads overdue instalments, accounting sync status and refunds; tells the owners and records a recommendation. Silent where accounting is not active; moves no money. ${INTERNAL}` },
  { skill_key: "manager.setup_readiness", classification: "safe", default: "on", reason: `Reads the setup checklist and accounting setup status; reminds the owners of open steps after a grace period. ${INTERNAL}` },
  { skill_key: "manager.continuity_watch", classification: "safe", default: "on", reason: `Reads the subscription and business verification state; warns the owners before something lapses. It changes no plan and charges nothing. ${INTERNAL}` },
  { skill_key: "manager.policy_guard", classification: "safe", default: "on", reason: `Checks pending approvals against the business's own policies and tells the owners of a conflict. Advisory: it never approves or rejects. ${INTERNAL}` },
  { skill_key: "manager.ledger_financial_insights", classification: "safe", default: "on", reason: `Reads authoritative accounting reports (profit and loss, cash flow, commitments, receivables ageing, budgets); tells the owners about a loss, commitments above cash, old customer balances and budgets nearly used, with a task each. Silent without a ledger; moves no money. ${INTERNAL}` },
  { skill_key: "manager.strategic_insights", classification: "safe", default: "on", reason: `Monthly summary from the sales summary with up to three recommendations. The deterministic summary needs no AI; an optional AI sentence is added only where Sedra AI is enabled for the business and its credit controls admit it. ${INTERNAL}` },
  { skill_key: "sales.new_order_check", classification: "safe", default: "on", reason: `Reads orders and stock; flags a missing delivery address or phone and oversold items, and adds a task with a message draft the merchant sends himself or herself. ${INTERNAL}` },
  { skill_key: "sales.delivery_confirmation", classification: "safe", default: "on", reason: `Reads shipped orders; asks the merchant to confirm delivery. Delivery is marked only by a person, never inferred from elapsed time. ${INTERNAL}` },
  { skill_key: "sales.order_exception_watch", classification: "safe", default: "on", reason: `Reads orders needing action and open return requests; adds a resolution task. ${INTERNAL}` },
  { skill_key: "sales.cancellation_request", classification: "safe", default: "on", reason: `Reads customer cancellation requests; prepares accept or decline for the authorised manager to run. It decides nothing itself. ${INTERNAL}` },
  { skill_key: "sales.pickup_ready", classification: "safe", default: "on", reason: `Reads preparation state; prepares a mark-ready action and a customer-collection task. No customer message is sent. ${INTERNAL}` },
  { skill_key: "sales.booking_no_show", classification: "safe", default: "on", reason: `Reads bookings; notes repeated no-shows on the customer only when a person runs the prepared action. ${INTERNAL}` },
  { skill_key: "sales.booking_reminders", classification: "safe", default: "on", reason: `Reads bookings; tells managers about appointments with no staff or no confirmation. Staff reminders stay with the reminder job. ${INTERNAL}` },
  { skill_key: "sales.vendor_fulfilment_sla", classification: "safe", default: "on", reason: `Reads vendor orders (marketplaces only); adds a task to contact a late vendor. ${INTERNAL}` },
  { skill_key: "sales.daily_demand_outlook", classification: "safe", default: "on", reason: `Reads the sales summary and booking calendar; sends tomorrow's expected demand. A moving average, no AI. ${INTERNAL}` },
  { skill_key: "sales.quotation_followup", classification: "safe", default: "on", reason: `Reads quotations from the accounting ledger; adds a follow-up task with a draft. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "sales.sales_trend", classification: "safe", default: "on", reason: `Reads the sales summary; reports a sustained weekly rise or fall. ${INTERNAL}` },
  { skill_key: "sales.customer_opportunities", classification: "safe", default: "on", reason: `Reads customers and orders; finds quiet customers and products bought together; adds a task with a draft. ${INTERNAL}` },
  { skill_key: "sales.receivables_followup", classification: "safe", default: "on", reason: `Reads instalments and receivables from the accounting ledger; adds a reminder task with a draft. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "finance.vat_return_readiness", classification: "safe", default: "on", reason: `Reads the VAT report, sync status and VAT settings; adds a filing task and prepares a period closing that only a person can approve with their own filing reference. Never files. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "finance.supplier_bills_due", classification: "safe", default: "on", reason: `Reads the payables report; prepares a supplier payment for approval or a task. Pays nothing itself. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "finance.payables_ageing", classification: "safe", default: "on", reason: `Reads the payables report; adds a review task. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "finance.bank_reconciliation_gap", classification: "safe", default: "on", reason: `Reads the bank reconciliation report; adds a task and prepares a bank clearing for approval with an empty statement date. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "finance.expense_anomalies", classification: "safe", default: "on", reason: `Reads recorded expenses; adds review tasks and prepares deleting a duplicate manual expense for approval. ${INTERNAL}` },
  { skill_key: "finance.cash_runway", classification: "safe", default: "on", reason: `Reads the cash flow report; adds a review task. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "finance.cost_centre_pl", classification: "safe", default: "on", reason: `Reads the cost centre report; adds review tasks. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "finance.fixed_assets_watch", classification: "safe", default: "on", reason: `Reads the fixed assets report; adds a task only. Posts nothing. ${INTERNAL}` },
  { skill_key: "finance.quotation_to_invoice", classification: "safe", default: "on", reason: `Reads converted quotations; adds an invoicing task. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "finance.month_end_close", classification: "safe", default: "on", reason: `Reads balance sheet, trial balance, bank reconciliation and sync status; adds a review task. Closes and files nothing. ${INTERNAL}` },
  { skill_key: "finance.customer_credit_risk", classification: "safe", default: "on", reason: `Reads receivables ageing, payment behaviour and customer classification; adds a review task. Sends no message to any customer. ${INTERNAL}` },
  { skill_key: "finance.cash_forecast", classification: "safe", default: "on", reason: `Reads ledger reports and recorded expenses; adds a planning task. Projections are labelled as such. ${INTERNAL}` },
  { skill_key: "finance.financial_ratios", classification: "safe", default: "on", reason: `Reads ledger reports; adds a review task. Computes ratios with disclosed formulas. ${INTERNAL}` },
  { skill_key: "finance.recurring_expenses", classification: "safe", default: "on", reason: `Reads recorded expenses; adds a check task. ${INTERNAL}` },
  { skill_key: "finance.data_integrity", classification: "safe", default: "on", reason: `Reads balance sheet, trial balance and sync status; adds review tasks. Changes nothing in the books. ${INTERNAL}` },
  { skill_key: "finance.monthly_briefing", classification: "safe", default: "on", reason: `Reads ledger reports and sends one briefing a month to owners and managers. No AI, no writes. ${INTERNAL}` },
  { skill_key: "support.unanswered_conversations", classification: "safe", default: "on", reason: `Reads open customer conversations; flags a customer waiting too long and prepares a reply the person edits and sends, and taking the conversation. Sends nothing itself. ${INTERNAL}` },
  { skill_key: "support.unresolved_ageing", classification: "safe", default: "on", reason: `Reads open conversations; flags old or silent ones and prepares a check-in the person edits and sends, or marking it resolved. ${INTERNAL}` },
  { skill_key: "support.repeat_contact", classification: "safe", default: "on", reason: `Reads recent conversations; flags a customer or order with repeated contact and adds a review task. Notices carry counts and ids only. ${INTERNAL}` },
  { skill_key: "support.complaint_patterns", classification: "safe", default: "on", reason: `Reads recent conversations (tags) and the orders behind complaints; flags repeated complaints or a product behind several, with a task. ${INTERNAL}` },
  { skill_key: "support.escalation_candidates", classification: "safe", default: "on", reason: `Reads open conversations; flags those with several warning signals and prepares the escalation (editable reason) for a manager to run, plus a reply. ${INTERNAL}` },
  { skill_key: "support.escalation_followup", classification: "safe", default: "on", reason: `Reads escalated conversations; flags overdue ones and prepares an update to the customer the person edits and sends, or a task. ${INTERNAL}` },
  { skill_key: "support.return_refund_backlog", classification: "safe", default: "on", reason: `Reads open return requests and refund conversations; prepares the accept or decline decision and, for an accepted return, the refund approval. It decides and refunds nothing itself. ${INTERNAL}` },
  { skill_key: "support.resolution_ready", classification: "safe", default: "on", reason: `Reads open conversations and their orders and return requests; prepares a confirmation reply the person edits and sends and marking the conversation resolved. ${INTERNAL}` },
  { skill_key: "support.service_quality", classification: "safe", default: "on", reason: `Reads conversation histories; flags a missed first-reply, resolution or reopen target and adds a review task. Silent without enough conversations. ${INTERNAL}` },
  { skill_key: "support.weekly_briefing", classification: "safe", default: "on", reason: `Reads conversations and return requests; sends one briefing a week to managers and owners. Silent without support activity. No AI. ${INTERNAL}` },
  { skill_key: "sales.discount_impact", classification: "safe", default: "on", reason: `Reads promotion performance and the sales summary; reports a large discount share. ${INTERNAL}` },
  { skill_key: "marketing.product_content_check", classification: "safe", default: "on", reason: `Reads the catalogue; tells the team about products with no photo, description or Arabic text and prepares suggested text for a person to edit and save. It edits and publishes nothing itself. ${INTERNAL}` },
  { skill_key: "marketing.seasonal_campaign_preview", classification: "safe", default: "on", reason: `Reads the commerce calendar, campaign proposals and website status; prepares a DRAFT campaign and a DRAFT website announcement for the person to run. It schedules and publishes nothing. ${INTERNAL}` },
  { skill_key: "marketing.campaign_review", classification: "safe", default: "on", reason: `Reads draft campaigns; prepares a private preview link and the scheduling approval a person gives. It schedules nothing itself. ${INTERNAL}` },
  { skill_key: "marketing.website_draft_review", classification: "safe", default: "on", reason: `Reads the website draft and its differences from the live site; prepares a preview link and the publishing approval a person gives. It publishes nothing itself. ${INTERNAL}` },
  { skill_key: "marketing.storefront_health", classification: "safe", default: "on", reason: `Reads the website; flags a stale site, missing home sections or no search description and adds a task. It changes nothing. ${INTERNAL}` },
  { skill_key: "marketing.seasonal_offer_draft", classification: "safe", default: "on", reason: `Reads campaign proposals and promotions; only where a maximum discount is set, prepares a DRAFT discount code that lowers no price until a person activates it. ${INTERNAL}` },
  { skill_key: "marketing.promotion_performance", classification: "safe", default: "on", reason: `Reads promotions and their performance; prepares turning off an unused active code for a person to run. Changes nothing itself. ${INTERNAL}` },
  { skill_key: "marketing.sales_opportunities", classification: "safe", default: "on", reason: `Reads product performance and the catalogue; suggests featuring an in-stock product with rising sales and adds a task. Changes nothing. ${INTERNAL}` },
  { skill_key: "marketing.seasonal_outlook", classification: "safe", default: "on", reason: `Reads the commerce calendar; sends one monthly look at the next seasonal moments, Hijri dates marked approximate. No writes. ${INTERNAL}` },
  { skill_key: "inventory.stockout_risk", classification: "safe", default: "on", reason: `Reads stock levels and orders; warns when an item will run out at the pace it sells and adds a reorder task. Quantities are projections. ${INTERNAL}` },
  { skill_key: "inventory.reorder_points", classification: "safe", default: "on", reason: `Reads stock levels and orders; tells the team where the low-stock alert level is too low and adds a review task. ${INTERNAL}` },
  { skill_key: "inventory.replenishment_plan", classification: "safe", default: "on", reason: `Reads stock, orders and the ledger's unit costs and open purchase orders; prepares a weekly draft purchase list as an editable task. It creates no purchase order and contacts no supplier. ${INTERNAL}` },
  { skill_key: "inventory.oversell_guard", classification: "safe", default: "on", reason: `Reads stock levels and open orders; tells the team an item is oversold and adds a task. It contacts no customer. ${INTERNAL}` },
  { skill_key: "inventory.stale_reservations", classification: "safe", default: "on", reason: `Reads stock levels and open orders; flags reserved stock no open order needs and adds a check task. It releases nothing. ${INTERNAL}` },
  { skill_key: "inventory.dead_stock", classification: "safe", default: "on", reason: `Reads stock, product sales and the ledger's unit costs; monthly list of slow and dead stock with a review task. Silent when sales cannot be read in full. ${INTERNAL}` },
  { skill_key: "inventory.overstock_watch", classification: "safe", default: "on", reason: `Reads stock and orders; monthly list of items with far more stock than needed and a review task. ${INTERNAL}` },
  { skill_key: "inventory.location_balancing", classification: "safe", default: "on", reason: `Reads stock per location; suggests a transfer between the business's own locations as a task. It moves no stock. ${INTERNAL}` },
  { skill_key: "inventory.hide_out_of_stock", classification: "safe", default: "on", reason: `Reads stock and product sales; prepares hiding a sold-out product from the store as an action the person runs, with a task to publish it again. It changes nothing itself. ${INTERNAL}` },
  { skill_key: "inventory.supplier_lateness", classification: "safe", default: "on", reason: `Reads the ledger's open purchase orders; adds a task with a draft message to a late supplier that the person edits and sends. Silent without a ledger; sends nothing. ${INTERNAL}` },
  { skill_key: "inventory.supplier_cost_trend", classification: "safe", default: "on", reason: `Reads the ledger's product profitability; monthly list of items whose cost per unit rose, with a review task. Silent without a ledger. ${INTERNAL}` },
  { skill_key: "inventory.fulfilment_backlog", classification: "safe", default: "on", reason: `Reads orders; one weekly summary of how old the open and shipped-not-delivered order backlog is, with a task. Per-order alerts stay with the sales assistant. ${INTERNAL}` },
]

/** The default for a skill key, or null when it is not classified (an unclassified skill is never switched on). */
export const defaultFor = (skillKey: string) => WORKFORCE_DEFAULT_SKILLS.find((d) => d.skill_key === skillKey) ?? null

/** Skills the defaults switch on. "propose_only" counts: the skill itself only ever proposes (tasks, approvals). */
export const defaultOnEntries = () => WORKFORCE_DEFAULT_SKILLS.filter((d) => d.default !== "off")

/**
 * Consistency rules, enforced by a unit test and re-checked before anything is applied: every registered skill is
 * classified; only a safe skill may be "on"; a safe skill calls only read capabilities plus SAFE_INTERNAL_WRITES; a
 * sensitive skill is never "on".
 */
export function defaultProblems(): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const d of WORKFORCE_DEFAULT_SKILLS) {
    if (seen.has(d.skill_key)) out.push(`${d.skill_key}: listed twice`)
    seen.add(d.skill_key)
    const skill = getSkill(d.skill_key)
    if (!skill) { out.push(`${d.skill_key}: not a registered skill`); continue }
    if (d.classification === "sensitive" && d.default === "on") out.push(`${d.skill_key}: a sensitive skill must be off or propose_only`)
    if (d.classification === "safe" && d.default === "propose_only") out.push(`${d.skill_key}: propose_only is for sensitive skills`)
    if (d.classification === "safe") {
      for (const name of skill.capabilities) {
        const cap = getCapability(name)
        if (!cap || (cap.action !== "read" && !(SAFE_INTERNAL_WRITES as readonly string[]).includes(name))) out.push(`${d.skill_key}: ${name} is not read-only or an allowed internal write, so the skill is not safe`)
      }
    }
    try { resolveParams(skill, null, d.params) } catch (e: any) { out.push(`${d.skill_key}: invalid default parameters (${e?.message ?? e})`) }
  }
  for (const s of listSkills()) if (!seen.has(s.key) && !s.key.startsWith("test.")) out.push(`${s.key}: registered but not classified in WORKFORCE_DEFAULT_SKILLS`)
  return out
}

export type SkillOutcome = { skill_key: string; outcome: "created" | "would_create" | "kept" | "skipped"; reason?: string; enabled?: boolean }
export type TenantOutcome = { tenant_id: string; handle?: string; skills: SkillOutcome[]; created: number; kept: number }

/**
 * Applies the defaults to one business. Idempotent and never overwrites: a skill that already has a stored setting
 * (a manager's explicit on, off or parameters, or an earlier default) is left exactly as it is, version and all. Only
 * a missing row is created (insert ... on conflict do nothing, so two workers or two runs cannot duplicate or clobber),
 * with source "default vN" in `updated_by`, and each created row writes a continuity-log audit row. `dryRun` reports
 * what would be created and writes nothing. Tenant-scoped by construction: every read and write carries `tenantId`.
 */
export async function applyWorkforceDefaults(c: any, tenantId: string, o: { actorId: string; channel?: string; requestId?: string | null; dryRun?: boolean; env?: NodeJS.ProcessEnv }): Promise<TenantOutcome> {
  const problems = defaultProblems()
  if (problems.length) throw new Error(`Workforce defaults are inconsistent: ${problems.join("; ")}`)
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const t = await tenantInfo(c, tenantId)
  const now = await dbNow(c)
  const skills: SkillOutcome[] = []
  for (const d of defaultOnEntries()) {
    const skill = getSkill(d.skill_key) as SkillDef
    const existing = (await pg.raw(`select id, enabled from foulad_workforce_skill where tenant_id = ? and skill_key = ? and deleted_at is null`, [tenantId, skill.key])).rows[0]
    if (existing) { skills.push({ skill_key: skill.key, outcome: "kept", enabled: !!existing.enabled }); continue }
    if (o.dryRun) { skills.push({ skill_key: skill.key, outcome: "would_create", enabled: true }); continue }
    const params: Params = resolveParams(skill, null, d.params)
    const next = "every_minutes" in skill.schedule ? now : nextSlot(skill, params, t?.timezone ?? "Asia/Bahrain", now)
    const id = generateEntityId(undefined, "wfsk")
    const ins = (await pg.raw(
      `insert into foulad_workforce_skill (id, tenant_id, skill_key, enabled, params, version, next_run_at, updated_by, created_at, updated_at)
       values (?, ?, ?, true, ?::jsonb, 1, ?, ?, now(), now())
       on conflict (tenant_id, skill_key) where deleted_at is null do nothing returning id`,
      [id, tenantId, skill.key, JSON.stringify(params), next.toISOString(), defaultSource()]
    )).rows[0]
    if (!ins) { skills.push({ skill_key: skill.key, outcome: "kept", reason: "set_concurrently" }); continue }
    skills.push({ skill_key: skill.key, outcome: "created", enabled: true })
    try {
      await c.resolve(BUSINESS_MEMORY_MODULE).createBusinessActivities({
        tenant_id: tenantId, entity_type: "settings", entity_id: ins.id, action: "workforce_skill_configured", summary: `${skill.title.en}: on (${defaultSource()})`,
        details: { specialist: skill.specialist, skill_key: skill.key, source: defaultSource(), defaults_version: WORKFORCE_DEFAULTS_VERSION, classification: d.classification, before: null, after: { enabled: true, params }, title: skill.title },
        actor_type: "system", actor_id: o.actorId, actor_label: null, channel: o.channel ?? "workflow", request_id: o.requestId ?? null,
      })
    } catch { /* the settings row carries the source; the admin action also writes a platform audit row */ }
  }
  return { tenant_id: tenantId, skills, created: skills.filter((s) => s.outcome === "created" || s.outcome === "would_create").length, kept: skills.filter((s) => s.outcome === "kept").length }
}

/**
 * New business hook (provisionTenant): applies the defaults when the release flag is on. Never blocks creation: the
 * admin action is the safety net for any business this missed.
 */
export async function applyDefaultsToNewBusiness(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env) {
  if (!workforceEnabled(env)) return null
  return applyWorkforceDefaults(c, tenantId, { actorId: "system:provision", channel: "workflow", env })
}

/**
 * The platform-admin action: by exact handles, or for every business. Handles that match no business are reported, not
 * guessed. `mode: "preview"` writes nothing. With the release flag off nothing is written either (the engine would not
 * run them), and the result says so.
 */
export async function applyWorkforceDefaultsTo(c: any, target: { handles: string[] } | { all: true }, o: { mode: "preview" | "apply"; actorId: string; requestId?: string | null; env?: NodeJS.ProcessEnv }) {
  const env = o.env ?? process.env
  const base = { defaults_version: WORKFORCE_DEFAULTS_VERSION, source: defaultSource(), mode: o.mode }
  if (!workforceEnabled(env)) return { ...base, skipped: "living_workforce_disabled" as const, businesses: [] as TenantOutcome[], not_found: [] as string[] }
  const tm = c.resolve(TENANT_MODULE)
  const handles = "handles" in target ? [...new Set(target.handles)] : null
  const tenants = handles ? await tm.listTenants({ handle: handles }, { take: handles.length }) : await tm.listTenants({}, { take: 5000 })
  const found = new Set(tenants.map((t: any) => t.handle))
  const businesses: TenantOutcome[] = []
  for (const t of tenants) businesses.push({ ...(await applyWorkforceDefaults(c, t.id, { actorId: o.actorId, channel: "app", requestId: o.requestId, dryRun: o.mode === "preview", env })), handle: t.handle })
  return { ...base, businesses, not_found: handles ? handles.filter((h) => !found.has(h)) : [], totals: { businesses: businesses.length, created: businesses.reduce((n, b) => n + b.created, 0), kept: businesses.reduce((n, b) => n + b.kept, 0) } }
}
