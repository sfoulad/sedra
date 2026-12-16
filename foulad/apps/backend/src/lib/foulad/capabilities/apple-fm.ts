import { z } from "zod"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { TENANT_MODULE } from "../../../modules/tenant"
import { activeModules } from "../business-modules"
import { nativeAvailability } from "../native-ai/execute"
import { effectiveCap, tenantCeiling } from "../native-ai/control"
import { ledgerOf, officeEnabled } from "./office"
import { validateDraft } from "../website"
import { effectiveAssistedBy } from "./website"
import { generationSchema } from "../apple-fm/generation-schema"
import { ASSISTED_BY, GENERATION_TARGETS } from "../apple-fm/shapes"
import { MAX_TOOL_CALLS_PER_SESSION, deviceTools } from "../apple-fm/device-tools"
import { MODEL_AVAILABILITY, ROUTING_TASKS, routeTask } from "../apple-fm/routing"
import { DeviceUsageEvent, MAX_EVENTS_PER_CALL, TELEMETRY_RATE_PER_MINUTE, aggregate, deviceUsageStoreOf, summarize } from "../apple-fm/device-usage"

/**
 * Apple Foundation Models contract, Core side (spec D7; docs/contracts/apple-fm.md). The app's on-device model drafts
 * structured changes; Core gives it the schemas, validates its output, lists the read-only tools it may call,
 * decides the routing, and counts on-device usage apart from cloud usage. Nothing here writes a draft or publishes.
 */
const DEVICE_ONLY = "Sedra app on-device AI contract (Apple Foundation Models); AI assistants use their own MCP tools."

defineCapability({
  name: "website.generation_schema",
  title: "Guided-generation schema for on-device AI",
  description: "A small JSON Schema for one on-device generation task, sized for a 4,096-token context: site (a layout plan of section types), section (one section_type), campaign_overlay, or copy (hero texts and announcement). Derived from the website schema and narrowed for mobile-first output (short English texts, few items, store links, images only by media library id). Includes approx_tokens. Validate the result with website.validate_draft.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: false,
  input: z.object({ target: z.enum(GENERATION_TARGETS).default("copy"), theme_id: z.string().max(40).optional(), section_type: z.string().max(40).optional(), industry: z.string().max(40).optional().describe("Sedra theme: the industry whose preset is returned (default retail)") }).strict(),
  handler: async (_ctx, i) => {
    const out = generationSchema(i.target, i.theme_id, i.section_type, i.industry)
    if (!out) throw new FouladError("invalid_input", "Unknown theme", { reason: "unknown_theme" })
    if (out.error) throw new FouladError("invalid_input", out.error === "section_type_required" ? "Give section_type for target=section" : "This section type is not generated for this theme", { reason: out.error, allowed_sections: out.allowed_sections })
    return out
  },
})

defineCapability({
  name: "website.validate_draft",
  title: "Validate a website draft change",
  description: "Checks a proposed website change (site patch, one section, a campaign overlay or copy) without saving anything: content safety (no HTML, CSS, scripts or templates), images only from the media library, the full website schema, theme and module compatibility, the business's own products, categories and services, and mobile-first limits. Returns valid, JSON-pointer issues and warnings, and normalized_patch to send to website.update_draft. Never publishes.",
  action: "read", scope: "storefront:read", minRole: "manager", tenantScoped: true, vendorAware: false, returnsUntrustedContent: true,
  input: z.object({
    target: z.enum(GENERATION_TARGETS).default("site"),
    patch: z.record(z.string(), z.unknown()),
    theme_id: z.string().max(40).optional(),
    if_revision: z.string().max(32).optional(),
    assisted_by: z.enum(ASSISTED_BY).optional(),
  }).strict(),
  // API clients are always validated as AI (assisted_by "cloud"), whatever they declare.
  handler: async (ctx, i) => validateDraft(ctx.container, ctx.tenantId!, { ...i, assisted_by: effectiveAssistedBy(ctx.actor, i.assisted_by) }, { vendorId: ctx.vendorId }),
})

defineCapability({
  name: "ai.device_tools.list",
  title: "On-device AI tools",
  description: "The read-only tools the Sedra app may offer its on-device model for this business, limited to what the signed-in person may read (catalogue, inventory, delivery options, business profile, website schema and draft, media). Never customers, orders, finance or writes. Tools run through /invoke as the person.",
  action: "read", scope: "platform:read", minRole: "viewer", tenantScoped: true, humanOnly: true, mcpExempt: DEVICE_ONLY,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    const tenant = await ctx.container.resolve(TENANT_MODULE).retrieveTenant(ctx.tenantId!)
    return { ...deviceTools({ actor: ctx.actor, tenant, activeModules: await activeModules(ctx.container, ctx.tenantId!) }), max_tool_calls_per_session: MAX_TOOL_CALLS_PER_SESSION, policy: { read_only: true, writes: "validate with website.validate_draft, then the person saves with website.update_draft" } }
  },
})

defineCapability({
  name: "ai.routing_policy",
  title: "Which AI path applies",
  description: "Deterministic routing for an AI-shaped task: deterministic Core (calculations, pricing, stock, scheduling, policies, validation, recommendation selection), on-device AI (English drafts when the device model is available), cloud AI (businesses on the AI allow-list with verified credits, ceilings, a served office and no suspension, on a person's request, never scheduled) or curated templates (Arabic without cloud eligibility, no device model).",
  action: "read", scope: "platform:read", minRole: "viewer", tenantScoped: true, humanOnly: true, mcpExempt: DEVICE_ONLY,
  input: z.object({
    task: z.enum(ROUTING_TASKS),
    locale: z.enum(["en", "ar"]),
    device_model: z.enum(MODEL_AVAILABILITY).default("unknown"),
    cloud_requested: z.boolean().default(false),
    trigger: z.enum(["person", "schedule"]).default("person"),
  }).strict(),
  handler: async (ctx, i) => {
    // Real businesses and test businesses alike: cloud only with every spend control in place (native-ai/control.ts
    // eligibility: env switch, allow-list, not suspended, activation, verified credits) plus a served office and ceilings.
    const store = ledgerOf(ctx.container)
    const native = await nativeAvailability(ctx.container, ctx.tenantId!, { store })
    let cloud: { eligible: boolean; reason: string | null } = { eligible: native.available, reason: native.reason }
    if (cloud.eligible) {
      const control = await store.control()
      if (!(await officeEnabled(ctx))) cloud = { eligible: false, reason: "not_activated" }
      else if ((effectiveCap(control) ?? 0) <= 0 || (tenantCeiling(control, ctx.tenantId!) ?? 0) <= 0 || control.run_ceiling_usd_e4 <= 0) cloud = { eligible: false, reason: "ai_budget_exhausted" }
    }
    const decision = routeTask({ ...i, cloud_eligible: cloud.eligible })
    return { ...decision, task: i.task, locale: i.locale, cloud }
  },
})

defineCapability({
  name: "ai.device_usage.record",
  title: "Record on-device AI usage",
  description: "Counts on-device AI usage events (task, language, outcome, latency, model availability) for this business, apart from cloud AI usage and at no cost. No prompt, output or other text is accepted or stored.",
  action: "write", scope: "platform:write", minRole: "operator", tenantScoped: true, humanOnly: true, mcpExempt: DEVICE_ONLY,
  // Own bucket: telemetry never uses up the person's ordinary write budget (30 per minute).
  rateBucket: { name: "device_usage", perMinute: TELEMETRY_RATE_PER_MINUTE },
  input: z.object({ events: z.array(DeviceUsageEvent).min(1).max(MAX_EVENTS_PER_CALL) }).strict(),
  preview: async (ctx, i) => ({ rows: aggregate(ctx.tenantId!, i.events, new Date()).length, events: i.events.reduce((n, e) => n + (e.count ?? 1), 0) }),
  handler: async (ctx, i) => {
    const rows = aggregate(ctx.tenantId!, i.events, new Date())
    await deviceUsageStoreOf(ctx.container).add(rows)
    return { recorded: rows.reduce((n, r) => n + r.count, 0), rows: rows.length, provider: "apple_on_device" }
  },
})

defineCapability({
  name: "ai.device_usage.summary",
  title: "On-device AI usage",
  description: "On-device AI usage of this business for a month (default: the current UTC month): counts by task, outcome, language, latency bucket and model availability. Separate from cloud AI usage; no cost.",
  action: "read", scope: "platform:read", minRole: "viewer", tenantScoped: true, humanOnly: true, mcpExempt: DEVICE_ONLY,
  input: z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }).strict(),
  handler: async (ctx, i) => {
    const period = i.period ?? new Date().toISOString().slice(0, 7)
    return summarize(period, await deviceUsageStoreOf(ctx.container).rows(period, ctx.tenantId!))
  },
})

