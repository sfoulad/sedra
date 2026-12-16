import { ON_DEVICE_LOCALES } from "./shapes"

/**
 * Routing policy for AI-shaped tasks in the Sedra app (spec D7; docs/contracts/apple-fm.md). Pure and deterministic:
 * the same inputs always give the same path.
 *
 * - Deterministic Core always handles calculations, policies, scheduling, validation, pricing and stock, and
 *   selects what to recommend (`path: "deterministic"`, `method: "core"`).
 * - On-device AI (Apple Foundation Models) drafts English copy, SEO, summaries, layout suggestions and structured
 *   patches, when the device reports the model available for the locale (`path: "on_device"`).
 * - Cloud AI (native AI, existing budget) only when the business is eligible (any business, test or real: on the AI
 *   allow-list, verified credits, ceilings configured, office served, not suspended; see the ai.routing_policy handler
 *   and native-ai/control.ts) AND a person asked for it; never from a schedule (`path: "cloud"`).
 * - Otherwise curated templates (`path: "deterministic"`, `method: "curated_template"`). Arabic on real businesses
 *   is always templates (owner decision 3, 2026-12-01): Apple Foundation Models do not support Arabic.
 */
export const DETERMINISTIC_TASKS = ["calculation", "pricing", "stock", "scheduling", "policy", "validation", "recommendation_selection"] as const
export const GENERATIVE_TASKS = ["site_draft", "section_draft", "campaign_overlay_draft", "copy", "seo", "summary", "layout_suggestion", "translation"] as const
export const ROUTING_TASKS = [...DETERMINISTIC_TASKS, ...GENERATIVE_TASKS] as const
export type RoutingTask = (typeof ROUTING_TASKS)[number]

/** Mirrors SystemLanguageModel.availability in the app (unavailable reasons), plus "unknown" for older builds. */
export const MODEL_AVAILABILITY = ["available", "device_not_eligible", "apple_intelligence_not_enabled", "model_not_ready", "unsupported_locale", "unknown"] as const
export type ModelAvailability = (typeof MODEL_AVAILABILITY)[number]

export type RoutingInput = {
  task: RoutingTask
  locale: "en" | "ar"
  /** What the device reports for the on-device model (SystemLanguageModel.availability + supportsLocale). */
  device_model: ModelAvailability
  /** True only when a person explicitly asked for cloud AI in this action. */
  cloud_requested: boolean
  trigger: "person" | "schedule"
  
  cloud_eligible: boolean
}

export type RoutingDecision = {
  path: "deterministic" | "on_device" | "cloud"
  method: "core" | "curated_template" | "apple_foundation_models" | "native_ai"
  reason_code: string
  /** What to do if the chosen path fails at run time (never cloud unless it was allowed here). */
  fallback: { path: "deterministic"; method: "curated_template" } | null
  uses_cloud_credits: boolean
}

const TEMPLATE = { path: "deterministic", method: "curated_template", fallback: null, uses_cloud_credits: false } as const

export function routeTask(i: RoutingInput): RoutingDecision {
  if ((DETERMINISTIC_TASKS as readonly string[]).includes(i.task)) return { path: "deterministic", method: "core", reason_code: "deterministic_task", fallback: null, uses_cloud_credits: false }
  const cloudAllowed = i.cloud_eligible && i.cloud_requested && i.trigger === "person"
  const cloud: RoutingDecision = { path: "cloud", method: "native_ai", reason_code: "cloud_requested_eligible", fallback: { path: "deterministic", method: "curated_template" }, uses_cloud_credits: true }
  const onDeviceLocale = (ON_DEVICE_LOCALES as readonly string[]).includes(i.locale)
  if (!onDeviceLocale) {
    // Arabic: never on device. A cloud-eligible business may use the cloud on request; otherwise templates.
    if (cloudAllowed) return cloud
    return { ...TEMPLATE, reason_code: i.cloud_eligible ? "locale_not_supported_on_device" : "arabic_templates_for_real_businesses" }
  }
  if (i.task === "translation") return cloudAllowed ? cloud : { ...TEMPLATE, reason_code: "translation_uses_templates" }
  if (i.device_model === "available") return { path: "on_device", method: "apple_foundation_models", reason_code: "on_device_available", fallback: { path: "deterministic", method: "curated_template" }, uses_cloud_credits: false }
  if (cloudAllowed) return { ...cloud, reason_code: "on_device_unavailable_cloud_requested" }
  return { ...TEMPLATE, reason_code: i.trigger === "schedule" ? "scheduled_never_cloud" : `on_device_${i.device_model}` }
}
