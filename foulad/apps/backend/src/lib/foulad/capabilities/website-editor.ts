import { z } from "zod"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { getSite, validateDraft, updateDraft, draftRevision, saveAcceptedMarks } from "../website"
import { effectiveAssistedBy, changedBy } from "./website"
import { ASSISTED_BY } from "../apple-fm/shapes"
import { WEBSITE_MODULE } from "../../../modules/website"
import { EditOp, applyOperations, compareConfigs, revertUnit, unitValue } from "../website-editor"
import { APPEARANCES, APPROVED_FONTS, ARTWORK, BUTTON_STYLES, COLOR_KEYS, GRADIENT_ANGLES, HEADER_STYLES, MOTIONS, RADIUS_STEPS, SPACINGS, TYPE_SCALES, blockingFindings, designFindings, paletteById, presetTokens } from "../website-design"
import { ACCEPTED_MAX, DRAFT_KEYS, hashOf, historyView, readHistory, restorable } from "../website-history"
import { mandatoryReport } from "../website-mandatory"

/**
 * Website Studio editor and design capabilities (docs/contracts/website-editor.md, website-design.md). Each one builds a
 * patch of whole top-level draft keys, validates it with validateDraft (THE validator, with strict_design) and writes it with
 * updateDraft (THE write path). None publishes; publication, rollback and scheduling stay approvals.
 */
const rev = z.string().max(32)
const assisted = z.enum(ASSISTED_BY).optional()

type Ctx = any
type Change = { patch: Record<string, unknown>; label: string; if_revision?: string; assisted_by?: any; op?: "edit" | "undo" | "redo" }

const asBy = (ctx: Ctx, declared?: any) => effectiveAssistedBy(ctx.actor, declared) ?? "manual"
export const designOutcome = (ctx: Ctx, i: { patch: Record<string, unknown>; if_revision?: string; assisted_by?: any }) =>
  validateDraft(ctx.container, ctx.tenantId!, { patch: i.patch, if_revision: i.if_revision, assisted_by: asBy(ctx, i.assisted_by), strict_design: true }, { vendorId: ctx.vendorId })

async function assertRevision(ctx: Ctx, ifRevision?: string) {
  const site = await getSite(ctx.container, ctx.tenantId!)
  const current = draftRevision(site.draft)
  if (ifRevision && ifRevision !== current) throw new FouladError("conflict", "The website draft changed since you read it. Read it again and reapply your change.", { reason: "revision_conflict", current_revision: current })
  return site
}

/** Validate, then write: the shared tail of every draft-changing capability here. */
async function commit(ctx: Ctx, c: Change) {
  const site = await assertRevision(ctx, c.if_revision)
  const v = await designOutcome(ctx, c)
  if (!v.valid) throw new FouladError("invalid_input", "The website change did not pass validation", { reason: "draft_validation_failed", issues: v.issues, warnings: v.warnings })
  const by = effectiveAssistedBy(ctx.actor, c.assisted_by)
  const r = await updateDraft(ctx.container, ctx.tenantId!, v.normalized_patch as Record<string, unknown>, undefined, c.if_revision, { ...changedBy(ctx), ...(by ? { assisted_by: by } : {}) }, { op: c.op ?? "edit", label: c.label })
  const h = readHistory(r.site.draft_changed_by)
  return { previous_revision: draftRevision(site.draft), draft_revision: r.revision, warnings: r.warnings, validation_warnings: v.warnings, history: { can_undo: h.cursor > 0, can_redo: h.cursor < h.entries.length } }
}
const outcomeView = (v: any) => ({ valid: v.valid, issues: v.issues, warnings: v.warnings, normalized_patch: v.normalized_patch, draft_revision: v.draft_revision, revision_matches: v.revision_matches })

/* ------------------------------------------------------------------ website.edit */

defineCapability({
  name: "website.edit", title: "Edit sections, navigation and footer",
  description: "Typed editor operations on the website DRAFT, applied in order as one validated step (nothing is published): section.add (type, fields, index or after_id), section.remove, section.move (to_index, or direction up/down with steps: the accessible alternative to drag and drop), section.duplicate, section.update (headings, descriptions, layout, product_ids, category_id; null clears a field), section.style (approved background, align, spacing, width, animation), section.visibility, navigation.set (header or footer), footer.update, announcement.set. Promotional banners are section.add of image_banner or cta_band. Mandatory storefront parts (sign-in, cart, checkout, consent) are not sections and cannot be touched; legal pages and footer policy links cannot be removed or hidden (mandatory_component_removed, mandatory_component_hidden). Same validator as website.update_draft. if_revision (from website.get) is required: a stale one is 409 revision_conflict. dry_run returns the validation outcome without writing. Undo with website.draft.undo.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ if_revision: rev, operations: z.array(EditOp).min(1).max(20), assisted_by: assisted }).strict(),
  preview: async (ctx, i) => {
    const site = await getSite(ctx.container, ctx.tenantId!)
    const plan = applyOperations(site.draft, i.operations)
    if (plan.issues.length) return { valid: false, issues: plan.issues, warnings: [], normalized_patch: null, draft_revision: draftRevision(site.draft), revision_matches: !i.if_revision || i.if_revision === draftRevision(site.draft), results: [] }
    const v = await designOutcome(ctx, { patch: plan.patch, if_revision: i.if_revision, assisted_by: i.assisted_by })
    return { ...outcomeView(v), results: plan.results }
  },
  handler: async (ctx, i) => {
    const site = await assertRevision(ctx, i.if_revision)
    const plan = applyOperations(site.draft, i.operations)
    if (plan.issues.length) throw new FouladError("invalid_input", "The website change did not pass validation", { reason: "draft_validation_failed", issues: plan.issues, warnings: [] })
    const r = await commit(ctx, { patch: plan.patch, label: i.operations.map((o) => o.op).join(", ").slice(0, 120), if_revision: i.if_revision, assisted_by: i.assisted_by })
    return { ...r, results: plan.results, changes_keys: Object.keys(plan.patch) }
  },
})

/* ------------------------------------------------------------------ design */

const hexc = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const DesignInput = z.object({
  if_revision: rev,
  palette: z.string().max(40).optional().describe("An approved palette id from website.schema design.palettes"),
  preset: z.string().max(20).optional().describe("An industry preset id (retail, cafe, beauty, services, fashion): all its tokens"),
  colors: z.object({ primary: hexc.optional(), secondary: hexc.optional(), accent: hexc.optional(), background: hexc.optional(), surface: hexc.optional(), text: hexc.optional(), muted: hexc.optional() }).strict().optional(),
  font_latin: z.string().max(40).optional(), font_arabic: z.string().max(40).optional(), heading_font: z.string().max(40).optional(),
  type_scale: z.enum(TYPE_SCALES).optional(), button_style: z.enum(BUTTON_STYLES).optional(), radius: z.number().int().min(0).max(99).optional().describe("px; an approved step"),
  spacing: z.enum(SPACINGS).optional(), motion: z.enum(MOTIONS).optional(), appearance: z.enum(APPEARANCES).optional(), art: z.enum(ARTWORK).optional(),
  header: z.object({ style: z.enum(HEADER_STYLES).optional(), sticky: z.boolean().optional(), centered: z.boolean().optional() }).strict().optional(),
  gradient: z.object({ from: hexc, to: hexc, angle: z.number().int().min(0).max(360).optional() }).strict().optional(),
  assisted_by: assisted,
}).strict()

/** The branding patch a design input means: catalogue tokens only, merged one level deep onto the current branding. */
export function designPatch(current: any, i: z.infer<typeof DesignInput>) {
  const issues: { pointer: string; code: string; message: string }[] = []
  let tokens: Record<string, any> = {}
  if (i.preset) { const t = presetTokens(i.preset); if (!t) issues.push({ pointer: "/preset", code: "token_not_approved", message: `Unknown preset "${i.preset}"` }); else tokens = { ...tokens, ...t } }
  if (i.palette) { const p = paletteById(i.palette); if (!p) issues.push({ pointer: "/palette", code: "token_not_approved", message: `Unknown palette "${i.palette}"` }); else tokens = { ...tokens, colors: { ...(tokens.colors ?? {}), ...p.colors } } }
  const { colors, header, gradient, radius, if_revision: _r, assisted_by: _a, palette: _p, preset: _s, ...flat } = i
  for (const [k, v] of Object.entries(flat)) if (v !== undefined) tokens[k] = v
  if (colors) { const { secondary, ...rest } = colors; tokens.colors = { ...(tokens.colors ?? {}), ...rest, ...(secondary ? { accent: secondary } : {}) }; if (secondary && colors.accent && colors.accent !== secondary) issues.push({ pointer: "/colors/secondary", code: "operation_invalid", message: "secondary is the accent colour; give only one of them" }) }
  if (header) tokens.header = { ...(tokens.header ?? {}), ...header }
  if (gradient) tokens.gradient = { from: gradient.from, to: gradient.to, angle: gradient.angle ?? 135 }
  if (radius !== undefined) { if (!(RADIUS_STEPS as readonly number[]).includes(radius)) issues.push({ pointer: "/radius", code: "token_not_approved", message: `The radius must be one of: ${RADIUS_STEPS.map((x) => `${x}px`).join(", ")}` }); else tokens.radius = `${radius}px` }
  if (gradient?.angle !== undefined && !(GRADIENT_ANGLES as readonly number[]).includes(gradient.angle)) issues.push({ pointer: "/gradient/angle", code: "token_not_approved", message: `The gradient angle must be one of: ${GRADIENT_ANGLES.join(", ")}` })
  for (const k of ["font_latin", "font_arabic", "heading_font"] as const) { const v = (flat as any)[k]; const list: readonly string[] = k === "font_arabic" ? APPROVED_FONTS.arabic : k === "heading_font" ? [...APPROVED_FONTS.latin, ...APPROVED_FONTS.arabic] : APPROVED_FONTS.latin; if (v !== undefined && !list.includes(v)) issues.push({ pointer: `/${k}`, code: "token_not_approved", message: `${k} must be one of: ${list.join(", ")}` }) }
  if (!Object.keys(tokens).length && !issues.length) issues.push({ pointer: "", code: "operation_invalid", message: "Give at least one design token, a palette or a preset" })
  const cur = current ?? {}
  const merged: any = { ...cur, ...tokens, colors: { ...(cur.colors ?? {}), ...(tokens.colors ?? {}) } }
  if (cur.header || tokens.header) merged.header = { ...(cur.header ?? {}), ...(tokens.header ?? {}) }
  return { branding: merged, issues, keys: Object.keys(tokens) }
}

defineCapability({
  name: "website.design.apply", title: "Apply design tokens",
  description: "Changes the website design on the DRAFT with approved design tokens only (nothing is published, no CSS): palette or industry preset, colours (primary, secondary = accent, background, surface, text, muted), fonts, type_scale, button_style, radius (approved px steps), spacing, motion, appearance, header, artwork, gradient. Unknown fonts, steps, palettes and any free-form value are refused (token_not_approved). Colour changes are checked for WCAG 2.2 AA contrast of text, links, secondary text and button labels: a failure is a validation error (contrast_insufficient) with the exact ratio. The closed catalogue is website.schema part design; website.contrast_check previews the findings. Business name, logo and favicon are profile-owned and refused for AI. if_revision is required (409 revision_conflict). dry_run validates without writing. Undo with website.draft.undo.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: DesignInput,
  preview: async (ctx, i) => {
    const site = await getSite(ctx.container, ctx.tenantId!)
    const d = designPatch((site.draft as any)?.branding, i)
    if (d.issues.length) return { valid: false, issues: d.issues, warnings: [], normalized_patch: null, draft_revision: draftRevision(site.draft), revision_matches: !i.if_revision || i.if_revision === draftRevision(site.draft) }
    const v = await designOutcome(ctx, { patch: { branding: d.branding }, if_revision: i.if_revision, assisted_by: i.assisted_by })
    return { ...outcomeView(v), tokens_changed: d.keys, accessibility: designFindings((v.normalized_patch as any)?.branding ?? d.branding) }
  },
  handler: async (ctx, i) => {
    const site = await assertRevision(ctx, i.if_revision)
    const d = designPatch((site.draft as any)?.branding, i)
    if (d.issues.length) throw new FouladError("invalid_input", "The design change did not pass validation", { reason: "draft_validation_failed", issues: d.issues, warnings: [] })
    const r = await commit(ctx, { patch: { branding: d.branding }, label: `design: ${d.keys.join(", ")}`.slice(0, 120), if_revision: i.if_revision, assisted_by: i.assisted_by })
    return { ...r, tokens_changed: d.keys, accessibility: designFindings(d.branding) }
  },
})

defineCapability({
  name: "website.contrast_check", title: "Check design accessibility",
  description: "Read-only WCAG 2.2 AA checks of the draft design (or of proposed colours, type_scale and spacing applied on top of it): contrast of text, links, secondary text and button labels with exact ratios, minimum body font size, tap-target spacing and reduced-motion safety, as structured findings (id, check, wcag, severity, passed, ratio, required). Findings with severity error that did not pass are enforced as validation errors by website.design.apply, website.edit and on publish. Also reports the mandatory storefront set (sign-in, cart, checkout, consent, legal pages).",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ colors: z.object({ primary: hexc.optional(), secondary: hexc.optional(), accent: hexc.optional(), background: hexc.optional(), surface: hexc.optional(), text: hexc.optional(), muted: hexc.optional() }).strict().optional(), type_scale: z.enum(TYPE_SCALES).optional(), spacing: z.enum(SPACINGS).optional(), motion: z.enum(MOTIONS).optional() }).strict(),
  handler: async (ctx, i) => {
    const site = await getSite(ctx.container, ctx.tenantId!)
    const b: any = (site.draft as any)?.branding ?? {}
    const { secondary, ...rest } = i.colors ?? {}
    const branding = { ...b, colors: { ...(b.colors ?? {}), ...rest, ...(secondary ? { accent: secondary } : {}) }, ...(i.type_scale ? { type_scale: i.type_scale } : {}), ...(i.spacing ? { spacing: i.spacing } : {}), ...(i.motion ? { motion: i.motion } : {}) }
    const anims = [...((site.draft as any)?.home?.sections ?? []), ...(((site.draft as any)?.pages ?? []).flatMap((p: any) => p.sections ?? []))].map((s: any) => s?.style?.animation).filter(Boolean)
    const findings = designFindings(branding, { animations: anims })
    const blocking = blockingFindings(findings)
    return { standard: "WCAG 2.2 AA", passed: blocking.length === 0, blocking: blocking.length, findings, mandatory: mandatoryReport(site.draft), based_on_revision: draftRevision(site.draft), proposed: !!(i.colors || i.type_scale || i.spacing || i.motion) }
  },
})

/* ------------------------------------------------------------------ history: undo and redo */

defineCapability({
  name: "website.draft.history", title: "Draft edit history",
  description: "The undo and redo stack of the website draft (at most 20 changes, newest last): id, time, label, keys changed, who, and whether it is currently applied. Read-only; the stack never contains or changes the published website or its versions.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true, input: z.object({}).strict(),
  handler: async (ctx) => { const s = await getSite(ctx.container, ctx.tenantId!); return { ...historyView(readHistory(s.draft_changed_by)), draft_revision: draftRevision(s.draft), published_version: s.published_version } },
})

async function step(ctx: Ctx, dir: "undo" | "redo", ifRevision?: string) {
  const site = await assertRevision(ctx, ifRevision)
  const h = readHistory(site.draft_changed_by)
  const e = dir === "undo" ? h.entries[h.cursor - 1] : h.entries[h.cursor]
  if (!e) throw new FouladError("conflict", dir === "undo" ? "There is nothing to undo" : "There is nothing to redo", { reason: dir === "undo" ? "nothing_to_undo" : "nothing_to_redo" })
  const cur = draftRevision(site.draft)
  if (cur !== (dir === "undo" ? e.rev_after : e.rev_before)) throw new FouladError("conflict", "The draft was changed outside the edit history, so this step cannot be applied safely", { reason: "history_stale", current_revision: cur })
  if (e.theme_changed) throw new FouladError("conflict", "That change included a theme switch; restore the theme with website.apply_template", { reason: "history_theme_change" })
  const source = dir === "undo" ? e.before : e.after
  const patch: Record<string, unknown> = {}
  for (const k of DRAFT_KEYS) if (k in source) patch[k] = restorable(k, source[k])
  return { site, entry: e, patch }
}
for (const dir of ["undo", "redo"] as const) {
  defineCapability({
    name: `website.draft.${dir}`, title: dir === "undo" ? "Undo the last draft change" : "Redo the undone draft change",
    description: dir === "undo" ? "Reverts the most recent change to the website DRAFT (from the draft edit history) through the same validator and write path. Published versions and the live website are never touched. 409 history_stale when the draft changed outside the history, nothing_to_undo when the stack is empty. if_revision optional. dry_run shows the result." : "Re-applies the draft change that was undone. A new edit after an undo drops the redo entries. Published versions are never touched. 409 history_stale or nothing_to_redo. if_revision optional. dry_run shows the result.",
    action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
    input: z.object({ if_revision: rev.optional(), assisted_by: assisted }).strict(),
    preview: async (ctx, i) => { const s = await step(ctx, dir, i.if_revision); const v = await designOutcome(ctx, { patch: s.patch, if_revision: i.if_revision, assisted_by: i.assisted_by }); return { ...outcomeView(v), would_restore: s.entry.label, keys: s.entry.keys } },
    handler: async (ctx, i) => {
      const s = await step(ctx, dir, i.if_revision)
      const r = await commit(ctx, { patch: s.patch, label: s.entry.label, if_revision: i.if_revision, assisted_by: i.assisted_by, op: dir })
      return { ...r, restored: s.entry.label, keys: s.entry.keys }
    },
  })
}

/* ------------------------------------------------------------------ compare, accept, discard */

const Ref = z.string().regex(/^(draft|published|version:\d{1,6})$/)
async function loadRef(ctx: Ctx, ref: string, site: any) {
  if (ref === "draft") return { ref, config: site.draft, theme_id: site.theme_id, version: null as number | null }
  if (ref === "published") return { ref, config: site.published ?? null, theme_id: site.published ? site.theme_id : null, version: site.published ? site.published_version : null }
  const n = Number(ref.slice(8))
  const [v] = await ctx.container.resolve(WEBSITE_MODULE).listWebsiteVersions({ tenant_id: ctx.tenantId, version: n }, { take: 1 })
  if (!v) throw new FouladError("not_found", "Version not found", { reason: "version_not_found" })
  return { ref, config: v.config, theme_id: v.theme_id, version: n }
}
async function compareFor(ctx: Ctx, fromRef: string, toRef: string) {
  const site = await getSite(ctx.container, ctx.tenantId!)
  const [a, b] = await Promise.all([loadRef(ctx, fromRef, site), loadRef(ctx, toRef, site)])
  const accepted = toRef === "draft" ? readHistory(site.draft_changed_by).accepted : {}
  const cmp = compareConfigs(a.config ?? { home: { sections: [] }, pages: [] }, b.config ?? { home: { sections: [] }, pages: [] }, { accepted, hashOf, fromTheme: a.theme_id, toTheme: b.theme_id })
  return { site, a, b, cmp }
}

defineCapability({
  name: "website.compare", title: "Compare website versions",
  description: "Read-only before/after comparison of the draft, the published website or any published version (from, to: draft, published or version:N; default published to draft). Returns a plain-language summary (en, ar), per-section changes (added, removed, edited with the fields, reordered, visibility), page and navigation changes, design-token changes by group (colors, typography, shape, spacing, motion, header, appearance, identity) with before and after values, and for each change a stable id for website.changes.accept and website.changes.discard, with accepted and actionable flags. Complements website.diff and website.versions.list.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ from: Ref.default("published"), to: Ref.default("draft") }).strict(),
  handler: async (ctx, i) => {
    const { site, a, b, cmp } = await compareFor(ctx, i.from, i.to)
    return { from: { ref: a.ref, version: a.version, revision: a.ref === "draft" ? draftRevision(a.config) : null }, to: { ref: b.ref, version: b.version, revision: b.ref === "draft" ? draftRevision(b.config) : null }, ...cmp, draft_revision: draftRevision(site.draft), published_version: site.published_version }
  },
})

const ChangeIds = z.array(z.string().regex(/^[a-z]+(:[A-Za-z0-9_:-]{1,80})?$/)).min(1).max(50)

defineCapability({
  name: "website.changes.accept", title: "Accept draft changes",
  description: "Marks individual changes between the published website and the draft (ids from website.compare: a section, a token group, a page, navigation) as reviewed and accepted. The draft is not changed, nothing is published and nothing goes live: publishing the whole draft stays website.publish, an approval a person gives. An accepted change stops being accepted if it is edited again.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: z.object({ change_ids: ChangeIds, if_revision: rev.optional() }).strict(),
  preview: async (ctx, i) => { const { cmp } = await compareFor(ctx, "published", "draft"); const known = new Set(cmp.changes.filter((c) => c.actionable).map((c) => c.id)); return { would_accept: i.change_ids.filter((x) => known.has(x)), unknown: i.change_ids.filter((x) => !known.has(x)) } },
  handler: async (ctx, i) => {
    const { site, cmp } = await compareFor(ctx, "published", "draft")
    if (i.if_revision && i.if_revision !== draftRevision(site.draft)) throw new FouladError("conflict", "The website draft changed since you read it.", { reason: "revision_conflict", current_revision: draftRevision(site.draft) })
    const known = new Set(cmp.changes.filter((c) => c.actionable).map((c) => c.id))
    const unknown = i.change_ids.filter((x) => !known.has(x))
    if (unknown.length) throw new FouladError("invalid_input", "Some changes are not part of the current comparison", { reason: "change_not_found", change_ids: unknown })
    const accepted = { ...readHistory(site.draft_changed_by).accepted }
    for (const id of i.change_ids) accepted[id] = hashOf(unitValue(site.draft, id))
    await saveAcceptedMarks(ctx.container, site, Object.fromEntries(Object.entries(accepted).filter(([id]) => known.has(id)).slice(-ACCEPTED_MAX)))
    return { accepted: i.change_ids, draft_revision: draftRevision(site.draft), published: false }
  },
})

async function discardPlan(ctx: Ctx, i: { change_ids: string[]; base?: string }) {
  const site = await getSite(ctx.container, ctx.tenantId!)
  const base = await loadRef(ctx, i.base ?? "published", site)
  if (!base.config) throw new FouladError("conflict", "The website was never published; there is nothing to go back to", { reason: "never_published" })
  const cmp = compareConfigs(base.config, site.draft, {})
  const known = new Set(cmp.changes.filter((c) => c.actionable).map((c) => c.id))
  const unknown = i.change_ids.filter((x) => !known.has(x))
  const draft: any = JSON.parse(JSON.stringify(site.draft))
  const done: string[] = []
  if (!unknown.length) for (const id of i.change_ids) if (revertUnit(draft, base.config, id)) done.push(id)
  const patch: Record<string, unknown> = {}
  for (const k of DRAFT_KEYS) if (JSON.stringify(draft[k] ?? null) !== JSON.stringify((site.draft as any)[k] ?? null)) patch[k] = restorable(k, draft[k] ?? null)
  return { site, unknown, done, patch }
}

defineCapability({
  name: "website.changes.discard", title: "Discard draft changes one by one",
  description: "Reverts individual changes (ids from website.compare: a section, its order or visibility, a token group, a page, navigation, a setting) of the DRAFT back to the published website (or base version:N) without touching anything else and without publishing. Goes through the same validator and write path, so a discard that would remove a legal page or make text unreadable is refused; it is recorded in the edit history and can be undone with website.draft.undo. website.discard_draft still discards everything. if_revision is required (409 revision_conflict). dry_run shows the result.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ change_ids: ChangeIds, base: Ref.refine((x) => x !== "draft", "base is published or a version").default("published"), if_revision: rev, assisted_by: assisted }).strict(),
  preview: async (ctx, i) => {
    const p = await discardPlan(ctx, i)
    if (p.unknown.length) return { valid: false, issues: p.unknown.map((x) => ({ pointer: "/change_ids", code: "change_not_found", message: `Change "${x}" is not part of the comparison` })), warnings: [], normalized_patch: null }
    const v = await designOutcome(ctx, { patch: p.patch, if_revision: i.if_revision, assisted_by: i.assisted_by })
    return { ...outcomeView(v), would_discard: p.done }
  },
  handler: async (ctx, i) => {
    await assertRevision(ctx, i.if_revision)
    const p = await discardPlan(ctx, i)
    if (p.unknown.length) throw new FouladError("invalid_input", "Some changes are not part of the current comparison", { reason: "change_not_found", change_ids: p.unknown })
    if (!Object.keys(p.patch).length) return { discarded: [], draft_revision: draftRevision(p.site.draft), published: false }
    const r = await commit(ctx, { patch: p.patch, label: `discard ${p.done.length} change(s)`, if_revision: i.if_revision, assisted_by: i.assisted_by })
    return { ...r, discarded: p.done, published: false }
  },
})
