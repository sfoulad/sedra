import { z } from "zod"
import { Section, THEMES, themeOf, type Theme } from "../website"
import { manifestOf, presetOf, SEDRA_THEME_ID } from "../themes"
import { STUDIO_VERSION } from "../website-studio"
import { GENERATABLE_SECTIONS, itemsMax, limitsFor, numberMax, textMax, type GenerationLimits } from "./limits"
import { CampaignOverlayDraft, CopyDraft, MEDIA_ID_PATTERN, ON_DEVICE_LOCALES, type GenerationTarget } from "./shapes"

/**
 * Guided-generation schemas for on-device AI (Apple Foundation Models via DynamicGenerationSchema in the Sedra app;
 * docs/contracts/apple-fm.md). Derived from the live website schema with z.toJSONSchema, exactly like website.schema,
 * then narrowed for mobile-first output: the theme's sections that a model may generate, tighter text lengths and
 * item counts, light animations only, links inside the store or https, and images only by media library id.
 *
 * The JSON Schema uses a small keyword subset that maps onto DynamicGenerationSchema: type, properties, required,
 * additionalProperties:false, enum, const, items, minItems, maxItems, minimum, maximum, maxLength, pattern, anyOf.
 * No $ref, no defaults, no formats. maxLength is advisory for the device (it has no length guide);
 * POST website/validate enforces every limit.
 */
export const GENERATION_SCHEMA_VERSION = 1

type J = Record<string, any>
const LINK_PATTERN = "^(/[^\\s]*|https://[^\\s]+)$"
const MEDIA_ID: J = { type: "string", pattern: MEDIA_ID_PATTERN, description: "Media library asset id (from the media tools); never a URL" }

const isLocalizedSchema = (s: J) => s?.type === "object" && s.properties && Object.keys(s.properties).every((k) => k === "en" || k === "ar") && "en" in s.properties

/** Narrows one z.toJSONSchema node in place (see module comment). `ctx` is the section type or nested place. */
function narrow(s: J, ctx: string, l: GenerationLimits): J {
  if (!s || typeof s !== "object") return s
  delete s.$schema
  delete s.default
  delete s.format
  if (s.oneOf) { s.anyOf = s.oneOf; delete s.oneOf }
  if (s.anyOf) s.anyOf = s.anyOf.map((x: J) => narrow(x, ctx, l))
  if (s.type !== "object" || !s.properties) return s
  const props: J = {}
  const required = new Set<string>(s.required ?? [])
  for (const [k, v0] of Object.entries<J>(s.properties)) {
    let v = v0
    // Layout details and ids are not generated (the app keeps section ids; style stays the merchant's or the theme's).
    if (k === "anchor" || k === "id" || k === "style" || k === "image_mobile_url") { required.delete(k); continue }
    if (k === "image_url" || (k === "url" && ctx.endsWith(".images"))) {
      const nk = k === "url" ? "media_id" : "image_media_id"
      props[nk] = { ...MEDIA_ID }
      if (required.has(k)) { required.delete(k); required.add(nk) }
      continue
    }
    if (isLocalizedSchema(v)) {
      // The device writes English only (ON_DEVICE_LOCALES): `ar` is left out to keep the schema small.
      const max = textMax(l, ctx, k)
      const en = { type: "string", ...(max != null ? { maxLength: Math.min(v.properties.en.maxLength ?? max, max) } : {}) }
      props[k] = { type: "object", properties: { en }, required: ["en"], additionalProperties: false }
      continue
    }
    if (k === "href") { props[k] = { type: "string", maxLength: Math.min(v.maxLength ?? 300, 300), pattern: v.pattern ?? LINK_PATTERN }; continue }
    if (k === "style" && v.properties?.animation) v.properties.animation = { type: "string", enum: [...l.animations] }
    if (v.type === "array") {
      const max = itemsMax(l, ctx, k)
      if (max != null) v.maxItems = Math.min(v.maxItems ?? max, max)
      if (v.items) v.items = narrow(v.items, `${ctx}.${k}`, l)
    } else if (v.type === "integer" || v.type === "number") {
      const max = numberMax(l, ctx, k)
      if (max != null) v.maximum = Math.min(v.maximum ?? max, max)
      delete v.default
    } else if (v.type === "object") v = narrow(v, k === "cta" || k === "cta_secondary" ? `${ctx}.cta` : `${ctx}.${k}`, l)
    else v = narrow(v, ctx, l)
    props[k] = v
  }
  s.properties = props
  s.required = [...required].filter((k) => k in props)
  if (!s.required.length) delete s.required
  s.additionalProperties = false
  return s
}

const js = (x: z.ZodTypeAny): J => JSON.parse(JSON.stringify(z.toJSONSchema(x, { target: "draft-2020-12", io: "input", unrepresentable: "any" })))

/** Section types a model may generate for this theme (theme support AND generatable). */
export function generatableSections(theme: Theme): string[] {
  return GENERATABLE_SECTIONS.filter((t) => theme.sections.includes(t))
}

function sectionSchemas(theme: Theme, l: GenerationLimits): J[] {
  const options: z.ZodTypeAny[] = (Section as any).options
  const allowed = new Set(generatableSections(theme))
  return options
    .map((o) => ({ o, type: (o as any).shape.type.value as string }))
    .filter((x) => allowed.has(x.type))
    .map((x) => narrow(js(x.o), x.type, l))
}

/** Rough token estimate (about 4 characters per token), for the 4,096-token on-device context. */
export const approxTokens = (x: unknown) => Math.ceil(JSON.stringify(x).length / 4)
/** Budget for schema plus instructions per target (owner and Sedra-Apple, iOS 27.2: 4,096 tokens in total). */
export const TOKEN_BUDGET = 1500

const INSTRUCTIONS: Record<GenerationTarget, string> = {
  site: "Plan a short mobile-first home page: choose and order section types only. Products first; no filler.",
  section: "Write one section for a mobile-first store. Short and specific. Use ids from the tools; never invent prices, stock, reviews or contact details.",
  campaign_overlay: "Write a short campaign overlay. No prices, discounts or claims. Products only by tool ids; links to /products, /categories, /collections or /search.",
  copy: "Write short hero and announcement texts. Specific, no filler, no invented facts.",
}
const COMMON = "Plain English text only: no HTML, links outside the store, or markdown. Images only by media id."

/**
 * The guided-generation contract for one small task, sized for the on-device context window:
 * - `site`: a layout plan (ordered section types and an optional announcement). The app then generates each section
 *   with `section` and validates the assembled home page with website/validate target "site".
 * - `section`: ONE section type (`section_type`, required).
 * - `campaign_overlay`, `copy` (hero texts and announcement).
 * Returns null for an unknown theme; { error } for a missing or unsupported section type.
 */
export function generationSchema(target: GenerationTarget, themeId?: string | null, sectionType?: string | null, industry?: string | null): any {
  const theme = (themeId ? themeOf(themeId) : THEMES[0]) ?? null
  if (!theme) return null
  // Limits come from the theme manifest (D4, themes/manifests): it can tighten the mobile-first defaults, never loosen them.
  const manifest = manifestOf(theme.id) ?? null
  const l = limitsFor(manifest)
  const allowed = generatableSections(theme)
  let schema: J
  if (target === "site") {
    schema = {
      type: "object",
      properties: {
        announcement: { type: "object", properties: { en: { type: "string", maxLength: l.announcement_max_chars } }, required: ["en"], additionalProperties: false },
        sections: { type: "array", minItems: 1, maxItems: l.home_sections_max, items: { type: "string", enum: allowed } },
      },
      required: ["sections"],
      additionalProperties: false,
    }
  } else if (target === "section") {
    if (!sectionType) return { error: "section_type_required", allowed_sections: allowed }
    if (!allowed.includes(sectionType)) return { error: "section_type_not_generatable", allowed_sections: allowed }
    schema = sectionSchemas(theme, l).find((x) => x.properties.type.const === sectionType)!
  } else if (target === "campaign_overlay") schema = narrow(js(CampaignOverlayDraft), "overlay", l)
  else schema = narrow(js(CopyDraft), "copy", l)
  const instructions = { en: `${INSTRUCTIONS[target]} ${COMMON}` }
  return {
    generation_version: GENERATION_SCHEMA_VERSION,
    format_version: 2,
    target,
    ...(target === "section" ? { section_type: sectionType } : {}),
    theme: { id: theme.id, version: theme.version, manifest_version: manifest?.version ?? null },
    on_device_locales: [...ON_DEVICE_LOCALES],
    allowed_sections: allowed,
    // Additive (2026-12-02, Website Studio): the Sedra theme's industry preset (artwork, accent, section order) and the
    // addressing attributes the storefront renders, so a generated plan can target stable ids (website-studio.md).
    ...(theme.id === SEDRA_THEME_ID ? { preset: ((p) => ({ id: p.id, art: p.art, accent: p.accent, home_order: p.order, hero_subtitle: p.hero.subtitle }))(presetOf(industry)), studio: { version: STUDIO_VERSION, id_attribute: "data-sedra-id", path_attribute: "data-sedra-path" } } : {}),
    limits: l,
    schema,
    instructions,
    approx_tokens: approxTokens(schema) + approxTokens(instructions.en),
    token_budget: TOKEN_BUDGET,
    validate: { method: "POST", path: "/sedra/app/businesses/{tenant}/website/validate", target: target === "site" ? "site (the assembled home page)" : target, assisted_by: "on_device" },
  }
}
