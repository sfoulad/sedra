import { failureOf } from "../approval-failure"
import { testActivityHiddenFrom } from "../qa-visibility"
import { z } from "zod"
import { moduleStates } from "../business-modules"
import { defineCapability, describeCapability, listEnabledCapabilities } from "../registry"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { roleIn, vendorScopeIn } from "../authz"
import { actorPermissions } from "../permissions"
import { TenantScope } from "../scope"
import { offeredTo, usableBy } from "../merchant-only"
import { CURRENCY_DECIMALS, DEFAULT_CURRENCY_DECIMALS, currencyDecimals } from "../money-precision"
import { guestCheckoutAudit } from "../guest-checkout-audit"
import { listBusinessActivity } from "../business-activity"

const tenantView = (t: any, role: string | null, vendorId: string | null = null) => ({
  id: t.id,
  handle: t.handle,
  name: t.name,
  status: t.status,
  mode: t.mode,
  your_vendor_id: vendorId,
  your_role: role,
  default_currency_code: t.default_currency_code,
  currency_decimals: currencyDecimals(t.default_currency_code), // decimals of the business currency (ISO 4217 minor units)
  default_locale: t.default_locale,
  supported_locales: t.supported_locales?.locales ?? [],
  timezone: t.timezone,
  domains: t.domains?.hosts ?? [],
})

defineCapability({
  name: "platform.capabilities",
  title: "List platform capabilities",
  description: "Lists every Sedra capability with its input schema, required scope and whether it needs approval. Capabilities this identity can call (scope, people-only and role) are marked usable.",
  action: "read",
  scope: "platform:read",
  minRole: "viewer",
  tenantScoped: false,
  input: z.object({}).strict(),
  handler: async (ctx) =>
    listEnabledCapabilities().filter((c) => offeredTo(ctx.actor, c)).map((c) => ({
      ...describeCapability(c),
      usable: usableBy(ctx.actor, c),
    })),
})

defineCapability({
  name: "platform.whoami",
  title: "Describe the current identity",
  description: "Returns the authenticated identity, its granted scopes and the businesses it can access with which role.",
  action: "read",
  scope: "platform:read",
  minRole: "viewer",
  tenantScoped: false,
  input: z.object({}).strict(),
  handler: async (ctx) => ({
    actor_type: ctx.actor.type,
    actor_id: ctx.actor.id,
    name: ctx.actor.name,
    platform_admin: ctx.actor.platformAdmin,
    scopes: ctx.actor.scopes,
    memberships: ctx.actor.memberships,
  }),
})

defineCapability({
  name: "tenants.list",
  title: "List authorized businesses",
  description: "Lists the businesses (tenants) this identity may operate, with currency, locales and its role. Use a business handle or id as the `tenant` argument of other tools.",
  action: "read",
  scope: "platform:read",
  minRole: "viewer",
  tenantScoped: false,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const svc = ctx.container.resolve(TENANT_MODULE)
    const filter = ctx.actor.platformAdmin ? {} : { id: Object.keys(ctx.actor.memberships) }
    if (!ctx.actor.platformAdmin && !Object.keys(ctx.actor.memberships).length) return []
    const rows = await svc.listTenants(filter, { take: 200, order: { name: "ASC" } })
    return rows.map((t: any) => tenantView(t, roleIn(ctx.actor, t.id), vendorScopeIn(ctx.actor, t.id)))
  },
})

defineCapability({
  name: "tenant.config.get",
  vendorAware: true,
  title: "Inspect business configuration",
  description: "Returns one business's configuration: currency, locales, timezone, domains, theme tokens, storefront content and the commerce resources it owns (sales channels, stock locations). Contains no secrets.",
  action: "read",
  scope: "platform:read",
  minRole: "viewer",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const svc = ctx.container.resolve(TENANT_MODULE)
    const t = await svc.retrieveTenant(ctx.tenantId!)
    return {
      ...tenantView(t, roleIn(ctx.actor, t.id), ctx.vendorId),
      your_permissions: actorPermissions(ctx.actor, t),
      currency_precision: { default_decimals: DEFAULT_CURRENCY_DECIMALS, decimals: CURRENCY_DECIMALS }, // currencies not listed use default_decimals
      theme: t.theme,
      content: t.content,
      settings: { payment_providers: ctx.vendorId ? [] : t.settings?.payment_providers ?? [], shipping: t.settings?.shipping ?? null, tax: t.settings?.tax ?? null },
      ...(ctx.vendorId ? {} : {
        sales_channel_ids: await TenantScope.salesChannelIds(ctx.container, t.id),
        stock_location_ids: await TenantScope.stockLocationIds(ctx.container, t.id),
      }),
    }
  },
})

defineCapability({
  name: "approvals.list",
  vendorAware: true,
  title: "List approval requests",
  description: "Lists sensitive operations awaiting or after human approval for a business. Agents cannot approve; a human must decide in the Sedra app.",
  action: "read",
  scope: "operations:read",
  minRole: "viewer",
  tenantScoped: true,
  input: z.object({ status: z.enum(["pending", "approved", "rejected", "executed", "failed", "expired"]).optional(), limit: z.number().int().min(1).max(100).default(20) }).strict(),
  handler: async (ctx, input) => {
    // A test business's approvals are listed only to QA credentials (qa-visibility.ts); others get an empty list.
    if (await testActivityHiddenFrom(ctx.container, ctx.actor, ctx.tenantId)) return []
    const gov = ctx.container.resolve(AGENT_GOVERNANCE_MODULE)
    const rows = await gov.listApprovalRequests({ tenant_id: ctx.tenantId!, ...(ctx.vendorId ? { vendor_id: ctx.vendorId } : {}), ...(input.status ? { status: input.status } : {}) }, { take: input.limit, order: { created_at: "DESC" } })
    return rows.map((r: any) => ({ id: r.id, capability: r.capability, status: r.status, preview: r.preview, reason: r.reason, requested_by: `${r.requested_by_type}:${r.requested_by_id}`, created_at: r.created_at, expires_at: r.expires_at, decided_at: r.decided_at, execution: r.result?.execution ?? null, ...(r.status === "failed" ? { failure: failureOf(r.result) } : {}) }))
  },
})

defineCapability({
  name: "operations.failed",
  title: "Review failed or denied operations",
  description: "Returns recent failed or denied capability calls for a business (from the audit log) to help diagnose integration or permission problems.",
  action: "read",
  scope: "operations:read",
  minRole: "viewer",
  tenantScoped: true,
  input: z.object({ limit: z.number().int().min(1).max(100).default(25) }).strict(),
  handler: async (ctx, input) => {
    const gov = ctx.container.resolve(AGENT_GOVERNANCE_MODULE)
    const rows = await gov.listAuditLogs({ tenant_id: ctx.tenantId!, status: ["failed", "denied"] }, { take: input.limit, order: { created_at: "DESC" } })
    return rows.map((r: any) => ({ id: r.id, at: r.created_at, capability: r.capability, status: r.status, error: r.error, actor: `${r.actor_type}:${r.actor_id}`, channel: r.channel, approval_id: r.result_summary?.approval_id ?? null }))
  },
})

defineCapability({
  name: "operations.audit_log",
  title: "Read the AI/integration audit log",
  description: "Returns recent audited operations for a business, newest first.",
  action: "read",
  scope: "operations:read",
  minRole: "manager",
  tenantScoped: true,
  input: z.object({ limit: z.number().int().min(1).max(200).default(50), actor_id: z.string().optional() }).strict(),
  handler: async (ctx, input) => {
    const gov = ctx.container.resolve(AGENT_GOVERNANCE_MODULE)
    const rows = await gov.listAuditLogs({ tenant_id: ctx.tenantId!, ...(input.actor_id ? { actor_id: input.actor_id } : {}) }, { take: input.limit, order: { created_at: "DESC" } })
    return rows.map((r: any) => ({ id: r.id, at: r.created_at, capability: r.capability, action: r.action_class, status: r.status, actor: `${r.actor_type}:${r.actor_id}`, channel: r.channel, duration_ms: r.duration_ms, error: r.error, approval_id: r.result_summary?.approval_id ?? null }))
  },
})

defineCapability({
  name: "operations.activity",
  title: "Business activity timeline",
  description: "What happened in this business, newest first, worded for its owner: orders, payments, bookings, stock, catalogue, prices, promotions, website, delivery and finance changes, and declined requests, with who did them (a person, a specialist, an assistant or Sedra). Reads, previews, refusals and sign-ins are never listed; the complete record is operations.audit_log. Paged with an opaque cursor.",
  action: "read",
  scope: "operations:read",
  minRole: "manager",
  tenantScoped: true,
  returnsUntrustedContent: true,
  input: z.object({ limit: z.number().int().min(1).max(100).default(50), cursor: z.string().max(200).optional(), lang: z.enum(["en", "ar"]).default("en") }).strict(),
  handler: async (ctx, input) => {
    if (await testActivityHiddenFrom(ctx.container, ctx.actor, ctx.tenantId)) return { events: [], next_cursor: null }
    return listBusinessActivity(ctx.container, ctx.tenantId!, { limit: input.limit, cursor: input.cursor ?? null, lang: input.lang })
  },
})

defineCapability({
  name: "jobs.status",
  title: "Monitor background jobs",
  description: "Shows the heartbeat of Sedra background jobs (last run, status, run count). Platform-wide, read-only. Platform administrators only.",
  action: "read",
  scope: "operations:read",
  minRole: "viewer",
  tenantScoped: false,
  platformOnly: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const gov = ctx.container.resolve(AGENT_GOVERNANCE_MODULE)
    const rows = await gov.listJobRuns({}, { take: 50 })
    return rows.map((r: any) => ({ name: r.name, status: r.status, last_started_at: r.last_started_at, last_finished_at: r.last_finished_at, runs: r.runs, details: r.details }))
  },
})

defineCapability({
  name: "platform.guest_checkout_audit",
  title: "Guest checkout audit",
  description: "Transition audit for the guest checkout prohibition (owner decision 2026-12-04): production businesses whose stored guest_checkout setting is still true. Under customer authentication v2 that setting is ignored (every business requires sign-in); while the flag is off they still allow guests. Counts the businesses that require sign-in explicitly or follow the platform default. QA and test businesses are excluded. Platform-wide, read-only, never rewrites a setting. Platform administrators only.",
  action: "read",
  scope: "platform:read",
  minRole: "viewer",
  tenantScoped: false,
  platformOnly: true,
  input: z.object({}).strict(),
  handler: async (ctx) => guestCheckoutAudit(ctx.container),
})

defineCapability({
  name: "business.modules.list",
  title: "List business modules",
  description: "Which business modules (physical products, marketplace, vending, reservations...) are enabled, entitled and active for the selected business, plus its plan features and limits. Read-only; enabling modules is reserved for the business owner in the Sedra app.",
  action: "read",
  scope: "platform:read",
  minRole: "viewer",
  tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const { modules, entitlements } = await moduleStates(ctx.container, ctx.tenantId!)
    return { modules: modules.map((m) => ({ id: m.id, status: m.status, enabled: m.enabled, entitled: m.entitled, active: m.active })), features: entitlements.features, limits: entitlements.limits, plan: entitlements.plan }
  },
})
