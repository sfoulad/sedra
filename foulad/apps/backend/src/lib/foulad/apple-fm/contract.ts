import type { DraftIssue } from "./safety"
import { toPointer } from "./safety"
import { AI_SITE_KEYS, PROFILE_OWNED_BRANDING_KEYS, PROFILE_OWNED_SITE_KEYS, accentReadable, contrastRatio } from "./shapes"
import { DEFAULT_LIMITS, GENERATABLE_SECTIONS, GENERATION_ANIMATIONS, MANDATORY_LIMIT_CODES } from "./limits"

/**
 * The AI website editing contract (docs/contracts/website-editing.md): which findings are errors (MANDATORY) and which
 * are warnings (ADVISORY mobile-first recommendations). Published by `website.schema` (editing_contract) and used by
 * validate_draft, so the documentation, the schema and the checks cannot drift. Leaf module (no website engine imports).
 */
export type Severity = "error" | "warning"
export type CodeInfo = { severity: Severity; applies_to: "everyone" | "ai_assisted"; category: string; meaning: string }

const e = (category: string, meaning: string, applies_to: CodeInfo["applies_to"] = "everyone"): CodeInfo => ({ severity: "error", applies_to, category, meaning })
const w = (category: string, meaning: string): CodeInfo => ({ severity: "warning", applies_to: "everyone", category, meaning })

/** Every validation code with its severity. A code is an error or a warning, never both. */
export const VALIDATION_CODES: Record<string, CodeInfo> = {
  // Content safety
  unsafe_markup: e("content_safety", "HTML tags, comments or event handlers"),
  unsafe_url: e("content_safety", "javascript: or data: URLs"),
  unsafe_css: e("content_safety", "CSS in a text field (use the section style options)"),
  unsafe_template: e("content_safety", "Template syntax such as {{ }}"),
  unsafe_character: e("content_safety", "Control, bidi-override or invisible characters"),
  forbidden_key: e("content_safety", "A key such as html, css or script"),
  // Technical limits
  invalid_json: e("technical", "The patch is not plain JSON"),
  too_large: e("technical", "The patch is larger than 64 KB"),
  too_long: e("technical", "A string is longer than 5,000 characters"),
  too_deep: e("technical", "The patch is nested more than 12 levels"),
  invalid_type: e("schema", "The patch (or a value) has the wrong type"),
  // Schema (Zod issue codes are passed through; these are the usual ones)
  invalid_union: e("schema", "A section or value matches no supported shape"),
  too_big: e("schema", "A value exceeds the schema maximum (the hard maxima in website.schema)"),
  too_small: e("schema", "A value is below the schema minimum"),
  unrecognized_keys: e("schema", "A field the schema does not define"),
  invalid_format: e("schema", "A value in the wrong format (hex colour, https URL, slug)"),
  invalid_value: e("schema", "A value outside the allowed set (for example an unknown animation or icon)"),
  custom: e("schema", "A schema refinement failed (for example a link that is not a path, https, mailto or tel)"),
  required: e("schema", "A required field is missing"),
  // Technical compatibility
  unknown_theme: e("technical", "The theme does not exist"),
  unsupported_section: e("technical", "The theme does not support this section type"),
  module_inactive: e("technical", "The section needs a module the business has not activated"),
  duplicate_slug: e("data_integrity", "Page slugs must be unique"),
  // Ownership and access
  key_not_allowed: e("access", "A key AI-assisted changes may not write", "ai_assisted"),
  profile_owned_key: e("access", "Business name, logo, favicon, contact details and social links belong to the business profile (business.profile.update)", "ai_assisted"),
  section_not_generatable: e("content_safety", "This section type (testimonials) is never written by AI: no invented social proof", "ai_assisted"),
  // Media and links
  unknown_media: e("media", "The media id is not in this business's media library"),
  url_not_in_media_library: e("media", "An image URL that is not a media library asset (use a media id)"),
  link_not_allowed: e("links", "A link that is not a store path or the business's own website", "ai_assisted"),
  // Data integrity
  unknown_reference: e("data_integrity", "A product, category or service that is not this business's"),
  // Accessibility
  contrast_insufficient: e("accessibility", "Text or a button label would not reach 4.5:1 contrast"),
  // Website Studio editor and design (docs/contracts/website-editor.md, website-design.md)
  token_not_approved: e("design", "A font (every write) or a design token (website.design.apply: palette, preset, radius step, gradient angle) outside the approved catalogue"),
  accessibility_failed: e("accessibility", "Minimum font size or tap-target spacing of the design tokens (WCAG 2.2 AA)"),
  mandatory_component_removed: e("mandatory", "A legal page or footer policy link would be removed"),
  mandatory_component_hidden: e("mandatory", "A legal page would have no visible section"),
  section_not_found: e("editor", "The section id is not in this website"),
  scope_not_found: e("editor", "The page slug does not exist"),
  section_type_immutable: e("editor", "The type and id of a section cannot be changed; add a new section"),
  invalid_move: e("editor", "The section cannot move that far"),
  operation_invalid: e("editor", "An editor operation or design input is incomplete or contradictory"),
  change_not_found: e("editor", "The change id is not part of the comparison"),
  // Advisory (warnings)
  text_too_long: w("mobile_first", "Text longer than the mobile-first recommendation (still within the schema maximum)"),
  too_many_items: w("mobile_first", "More sections or items than recommended (carousel, featured, FAQ, gallery, features)"),
  limit_exceeded: w("mobile_first", "A list limit above the recommendation"),
  animation_not_allowed: w("mobile_first", "An animation beyond the light set (zoom, slide and stagger are supported but heavy)"),
  multiple_heroes: w("mobile_first", "More than one hero pushes products below the first screen on mobile"),
  missing_translation: w("quality", "A text given in only one language"),
  duplicate_id: w("data_integrity", "Section ids repeat; the server assigns new ids"),
  revision_conflict: w("concurrency", "The draft changed since it was read; update_draft answers 409"),
}

/** Contrast codes appear as errors for AI-assisted changes that touch the colours, and as warnings otherwise. */
export const CONTRAST_MIN = 4.5

/** Text and button colour findings for a (merged) branding object. Pure. */
export function brandingContrastIssues(branding: any): DraftIssue[] {
  const c = branding?.colors
  if (!c || typeof c !== "object") return []
  const out: DraftIssue[] = []
  const pair = (fg: string, bg: string, what: string) => {
    if (typeof c[fg] !== "string" || typeof c[bg] !== "string") return
    const r = contrastRatio(c[fg], c[bg])
    if (r < CONTRAST_MIN) out.push({ pointer: toPointer(["branding", "colors", fg]), code: "contrast_insufficient", message: `${what}: ${r.toFixed(1)}:1 (needs ${CONTRAST_MIN}:1)` })
  }
  pair("text", "background", "Text on the page background")
  pair("text", "surface", "Text on cards and panels")
  pair("muted", "background", "Secondary text on the page background")
  for (const k of ["primary", "accent"]) if (typeof c[k] === "string" && !accentReadable(c[k])) out.push({ pointer: toPointer(["branding", "colors", k]), code: "contrast_insufficient", message: `Button text on this ${k} colour would not reach ${CONTRAST_MIN}:1 with white or near-black` })
  return out
}

/** The editing contract published by `website.schema` (additive `editing_contract`). */
export function editingContract() {
  return {
    version: 1,
    flow: ["draft (AI edits directly)", "validate (website.validate_draft; update_draft dry_run returns the same outcome)", "preview (website.preview_link)", "publication approval (website.publish, a person approves once)", "published"],
    outcome: { valid: "true when issues is empty", issues: "errors: the change is refused (400 invalid_input, reason draft_validation_failed)", warnings: "advisory: the change is saved", normalized_patch: "send this unchanged to update_draft when valid" },
    keys: {
      ai_editable_in_draft: [...AI_SITE_KEYS],
      profile_owned: { site_keys: [...PROFILE_OWNED_SITE_KEYS], branding_keys: [...PROFILE_OWNED_BRANDING_KEYS], change_with: "business.profile.update (its access rules and approvals apply; legal identity is owner-only and never AI)", precedence: "The business profile wins when the site is rendered; the draft values are only a fallback for compatibility." },
      publication: "Publishing and rollback stay an approval (website.publish, website.rollback): AI only creates the request; a person approves once.",
      branding_merge: "For AI-assisted changes `branding` is merged onto the draft one level deep (colors, header, gradient): send only what changes.",
    },
    mandatory: {
      content_safety: "No HTML, CSS, scripts, templates, executable URLs, control or invisible characters; no invented testimonials",
      links: "AI-written links point only to store paths (/products) or the business's own domains (https, no port)",
      media: "Images only from the business's media library (use image_media_id / media_id)",
      schema_and_technical: "Every field, type and maximum in website.schema (config and sections); theme and module compatibility; patch at most 64 KB",
      references: "Products, categories and services must belong to the business (and to a vendor seat's scope)",
      accessibility: `Text contrast at least ${CONTRAST_MIN}:1 (text and muted text on background and surface; button text on primary and accent)`,
      data_integrity: "Unique page slugs and ids; revision check (if_revision)",
    },
    advisory_recommendations: {
      note: "Warnings for everyone. An authorised merchant's explicit request may exceed them within the schema maxima. The on-device generation schema keeps these defaults.",
      home_sections_max: DEFAULT_LIMITS.home_sections_max, banner_max_height_mobile_px: DEFAULT_LIMITS.banner_max_height_mobile_px, announcement_max_chars: DEFAULT_LIMITS.announcement_max_chars,
      featured_max_products: DEFAULT_LIMITS.featured_max_products, categories_max: DEFAULT_LIMITS.categories_max, services_max: DEFAULT_LIMITS.services_max,
      product_collection_limit_max: DEFAULT_LIMITS.product_collection_limit_max, category_grid_limit_max: DEFAULT_LIMITS.category_grid_limit_max,
      features_items_max: DEFAULT_LIMITS.features_items_max, faq_items_max: DEFAULT_LIMITS.faq_items_max, gallery_images_max: DEFAULT_LIMITS.gallery_images_max,
      text_max: DEFAULT_LIMITS.text_max, recommended_animations: [...GENERATION_ANIMATIONS], theme_manifests_may_tighten: true,
    },
    generatable_sections: [...GENERATABLE_SECTIONS],
    mandatory_limit_codes: [...MANDATORY_LIMIT_CODES],
    media_fields: { in_patch: { image_media_id: "replaces image_url", media_id: "replaces gallery image url" }, stored_as: ["image_url", "logo_url", "logo_dark", "favicon_url", "seo.image_url", "gallery images[].url"] },
    codes: VALIDATION_CODES,
  }
}
