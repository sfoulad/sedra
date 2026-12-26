import { z } from "zod"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { ASSISTED_BY } from "../apple-fm/shapes"
import { studioEnabled } from "../website-studio-access"
import { draftRevision, getSite, updateDraft } from "../website"
import { FONTS, changedBy, draftOutcome, effectiveAssistedBy } from "./website"
import { APPEARANCES, ARTWORK, BUTTON_STYLES, GRADIENT_ANGLES, HEADER_STYLES, MOTIONS, RADIUS_STEPS, SPACINGS, TYPE_SCALES, blockingFindings, designFindings, paletteById, presetTokens } from "../website-design"

/**
 * Website Studio design controls: approved design tokens only (website.design.apply) and advisory accessibility
 * findings (website.contrast_check). Both are Studio capabilities (same flag and refusal as website.editor.apply). A design
 * change is validated and saved by the same path as every draft edit (draftOutcome, then updateDraft with its
 * compare-and-swap): there is no second validator and no second write path. Nothing is published.
 */
const rev = z.string().max(32).describe("draft_revision from website.get; a concurrent edit is refused with revision_conflict")
const hexc = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const colorShape = { primary: hexc.optional(), secondary: hexc.optional(), accent: hexc.optional(), background: hexc.optional(), surface: hexc.optional(), text: hexc.optional(), muted: hexc.optional() }

async function gate(ctx: any) {
  if (!(await studioEnabled(ctx.container, ctx.tenantId!))) throw new FouladError("forbidden", "Website Studio is not switched on for this business. Use website.update_draft.", { reason: "website_studio_disabled" })
}

const DesignInput = z.object({
  if_revision: rev,
  palette: z.string().max(40).optional().describe("An approved palette id from website.schema design.palettes"),
  preset: z.string().max(20).optional().describe("An industry preset id (retail, cafe, beauty, services, fashion): all its tokens"),
  colors: z.object(colorShape).strict().optional(),
  font_latin: z.string().max(40).optional(), font_arabic: z.string().max(40).optional(), heading_font: z.string().max(40).optional(),
  type_scale: z.enum(TYPE_SCALES).optional(), button_style: z.enum(BUTTON_STYLES).optional(), radius: z.number().int().min(0).max(99).optional().describe("px; an approved step"),
  spacing: z.enum(SPACINGS).optional(), motion: z.enum(MOTIONS).optional(), appearance: z.enum(APPEARANCES).optional(), art: z.enum(ARTWORK).optional(),
  header: z.object({ style: z.enum(HEADER_STYLES).optional(), sticky: z.boolean().optional(), centered: z.boolean().optional() }).strict().optional(),
  gradient: z.object({ from: hexc, to: hexc, angle: z.number().int().min(0).max(360).optional() }).strict().optional(),
  assisted_by: z.enum(ASSISTED_BY).optional(),
}).strict()

type Issue = { pointer: string; code: string; message: string }

/** The branding a design input means: catalogue tokens only, merged one level deep onto the current branding. */
export function designPatch(current: any, i: z.infer<typeof DesignInput>) {
  const issues: Issue[] = []
  const refuse = (pointer: string, message: string) => issues.push({ pointer, code: "token_not_approved", message })
  let tokens: Record<string, any> = {}
  if (i.preset) { const t = presetTokens(i.preset); if (!t) refuse("/preset", `Unknown preset "${i.preset}"`); else tokens = { ...tokens, ...t } }
  if (i.palette) { const p = paletteById(i.palette); if (!p) refuse("/palette", `Unknown palette "${i.palette}"`); else tokens = { ...tokens, colors: { ...(tokens.colors ?? {}), ...p.colors } } }
  const { colors, header, gradient, radius, if_revision: _r, assisted_by: _a, palette: _p, preset: _s, ...flat } = i
  for (const [k, v] of Object.entries(flat)) if (v !== undefined) tokens[k] = v
  if (colors) {
    const { secondary, ...rest } = colors
    tokens.colors = { ...(tokens.colors ?? {}), ...rest, ...(secondary ? { accent: secondary } : {}) }
    if (secondary && colors.accent && colors.accent !== secondary) issues.push({ pointer: "/colors/secondary", code: "operation_invalid", message: "secondary is the accent colour; give only one of them" })
  }
  if (header) tokens.header = { ...(tokens.header ?? {}), ...header }
  if (gradient) { if (gradient.angle !== undefined && !(GRADIENT_ANGLES as readonly number[]).includes(gradient.angle)) refuse("/gradient/angle", `The gradient angle must be one of: ${GRADIENT_ANGLES.join(", ")}`); tokens.gradient = { from: gradient.from, to: gradient.to, angle: gradient.angle ?? 135 } }
  if (radius !== undefined) { if (!(RADIUS_STEPS as readonly number[]).includes(radius)) refuse("/radius", `The radius must be one of: ${RADIUS_STEPS.map((x) => `${x}px`).join(", ")}`); else tokens.radius = `${radius}px` }
  const fonts: Array<[string, readonly string[]]> = [["font_latin", FONTS.latin], ["font_arabic", FONTS.arabic], ["heading_font", [...FONTS.latin, ...FONTS.arabic]]]
  for (const [k, list] of fonts) { const v = (flat as any)[k]; if (v !== undefined && !list.includes(v)) refuse(`/${k}`, `${k} must be one of: ${list.join(", ")}`) }
  if (!Object.keys(tokens).length && !issues.length) issues.push({ pointer: "", code: "operation_invalid", message: "Give at least one design token, a palette or a preset" })
  const cur = current ?? {}
  const merged: any = { ...cur, ...tokens, colors: { ...(cur.colors ?? {}), ...(tokens.colors ?? {}) } }
  if (cur.header || tokens.header) merged.header = { ...(cur.header ?? {}), ...(tokens.header ?? {}) }
  return { branding: merged, issues, keys: Object.keys(tokens) }
}

const animationsOf = (draft: any) => [...(draft?.home?.sections ?? []), ...(draft?.pages ?? []).flatMap((p: any) => p.sections ?? [])].map((s: any) => s?.style?.animation).filter(Boolean)
const advisory = (branding: any, draft: any) => { const findings = designFindings(branding, { animations: animationsOf(draft) }); return { standard: "WCAG 2.2 AA", advisory: true, passed: blockingFindings(findings).length === 0, findings } }

async function plan(ctx: any, i: z.infer<typeof DesignInput>) {
  await gate(ctx)
  const site = await getSite(ctx.container, ctx.tenantId!)
  const revision = draftRevision(site.draft)
  if (i.if_revision !== revision) throw new FouladError("conflict", "The website draft changed since you read it. Read it again and reapply your change.", { reason: "revision_conflict", current_revision: revision })
  const d = designPatch((site.draft as any)?.branding, i)
  if (d.issues.length) throw new FouladError("invalid_input", "The design change did not pass validation", { reason: "draft_validation_failed", issues: d.issues, warnings: [] })
  const v = await draftOutcome(ctx, { patch: { branding: d.branding }, if_revision: i.if_revision, assisted_by: i.assisted_by })
  if (!v.valid) throw new FouladError("invalid_input", "The website change did not pass validation", { reason: "draft_validation_failed", issues: v.issues, warnings: v.warnings })
  return { site, d, v, revision }
}

defineCapability({
  name: "website.design.apply", title: "Apply design tokens",
  description: "Changes the website design on the DRAFT with approved design tokens only (nothing is published, no CSS): palette or industry preset, colours (primary, secondary = accent, background, surface, text, muted), fonts, type_scale, button_style, radius (approved px steps), spacing, motion, appearance, header, artwork, gradient. Unknown fonts, steps, palettes and free-form values are refused (token_not_approved). The closed catalogue is website.schema part design. The result carries advisory WCAG 2.2 AA findings with exact ratios; the write floor is the website content rules. if_revision is required (409 revision_conflict). Business name, logo and favicon are profile-owned. Supports dry_run. Undo with website.editor.apply restore.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: DesignInput,
  preview: async (ctx, i) => {
    const p = await plan(ctx, i)
    return { tokens_changed: p.d.keys, warnings: p.v.warnings, previous: Object.fromEntries(p.d.keys.map((k) => [k, ((p.site.draft as any)?.branding ?? {})[k] ?? null])), accessibility: advisory((p.v.normalized_patch as any)?.branding ?? p.d.branding, p.site.draft) }
  },
  handler: async (ctx, i) => {
    const p = await plan(ctx, i)
    const assisted = effectiveAssistedBy(ctx.actor, i.assisted_by)
    const r = await updateDraft(ctx.container, ctx.tenantId!, p.v.normalized_patch as Record<string, unknown>, undefined, i.if_revision, { ...changedBy(ctx), ...(assisted ? { assisted_by: assisted } : {}) })
    const branding = (r.site.draft as any)?.branding
    return { draft_revision: r.revision, tokens_changed: p.d.keys, previous: Object.fromEntries(p.d.keys.map((k) => [k, ((p.site.draft as any)?.branding ?? {})[k] ?? null])), warnings: p.v.warnings, accessibility: advisory(branding, r.site.draft) }
  },
})

defineCapability({
  name: "website.contrast_check", title: "Check design accessibility",
  description: "Read-only, advisory WCAG 2.2 AA checks of the draft design, or of proposed colours, type_scale, spacing and motion applied on top of it: contrast of text, links, secondary text and button labels with exact ratios, non-text contrast, minimum body font size, tap-target spacing and reduced-motion safety, as structured findings (id, check, wcag, severity, passed, ratio, required, pointer). Nothing is written and no setting is enforced by this check.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ colors: z.object(colorShape).strict().optional(), type_scale: z.enum(TYPE_SCALES).optional(), spacing: z.enum(SPACINGS).optional(), motion: z.enum(MOTIONS).optional() }).strict(),
  handler: async (ctx, i) => {
    await gate(ctx)
    const site = await getSite(ctx.container, ctx.tenantId!)
    const b: any = (site.draft as any)?.branding ?? {}
    const { secondary, ...rest } = i.colors ?? {}
    const branding = { ...b, colors: { ...(b.colors ?? {}), ...rest, ...(secondary ? { accent: secondary } : {}) }, ...(i.type_scale ? { type_scale: i.type_scale } : {}), ...(i.spacing ? { spacing: i.spacing } : {}), ...(i.motion ? { motion: i.motion } : {}) }
    const findings = designFindings(branding, { animations: animationsOf(site.draft) })
    const blocking = blockingFindings(findings)
    return { standard: "WCAG 2.2 AA", advisory: true, passed: blocking.length === 0, failing: blocking.length, findings, based_on_revision: draftRevision(site.draft), proposed: !!(i.colors || i.type_scale || i.spacing || i.motion) }
  },
})

