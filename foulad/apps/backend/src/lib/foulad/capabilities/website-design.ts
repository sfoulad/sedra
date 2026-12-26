import { z } from "zod"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { draftRevision, getSite, updateDraft } from "../website"
import { brandingContrastIssues } from "../apple-fm/contract"
import { designCatalogue, designInput, designIssues, designPatch, type DesignInput } from "../website-design"
import { studioEnabled } from "../website-studio-access"
import { changedBy, draftOutcome, effectiveAssistedBy } from "./website"

/** Website design controls (assistants and the app): approved tokens only, DRAFT only, revision-checked. */

/** Part of Website Studio: off by default (website-studio-access.ts). */
async function assertStudio(ctx: any) {
  if (!(await studioEnabled(ctx.container, ctx.tenantId!))) throw new FouladError("forbidden", "Website Studio is not switched on for this business.", { reason: "website_studio_disabled" })
}

/** Validates one design change against the current draft; writes nothing. */
async function outcome(ctx: any, i: z.infer<typeof designInput>) {
  await assertStudio(ctx)
  const { if_revision, ...change } = i
  if (!Object.keys(change).length) throw new FouladError("invalid_input", "Choose at least one design setting")
  const site = await getSite(ctx.container, ctx.tenantId!)
  const current = draftRevision(site.draft)
  if (if_revision !== current) throw new FouladError("conflict", "The website draft changed since you read it. Read it again and reapply your change.", { reason: "revision_conflict", current_revision: current })
  const draft = site.draft as any
  const patch = designPatch(draft, change as DesignInput)
  const v = await draftOutcome(ctx, { patch, if_revision, assisted_by: effectiveAssistedBy(ctx.actor) })
  // These controls refuse for everyone, not only for assistants.
  const colours = JSON.stringify(patch.branding.colors) !== JSON.stringify(draft.branding?.colors)
  const all = [...v.issues, ...designIssues(draft.branding, patch.branding), ...(colours ? brandingContrastIssues(patch.branding) : [])]
  const issues = [...new Map(all.map((x) => [`${x.code}${x.pointer}`, x])).values()]
  const before: any = { ...draft.branding, footer_show_locations: draft.footer?.show_locations }
  const after: any = { ...patch.branding, ...(patch.footer ? { footer_show_locations: patch.footer.show_locations } : { footer_show_locations: draft.footer?.show_locations }) }
  const changes = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k])).map((k) => ({ setting: k, from: before[k] ?? null, to: after[k] ?? null }))
  return { valid: issues.length === 0, issues, warnings: v.warnings.filter((w) => !issues.some((x) => x.code === w.code && x.pointer === w.pointer)), changes, draft_revision: current, normalized: v.normalized_patch as Record<string, unknown> | null }
}

defineCapability({
  name: "website.design.get", title: "Get website design controls",
  description: "The draft's current design settings with its draft_revision, and every approved choice: palettes, industry presets, fonts, type scale, button style, spacing, corner radius, header style, animation level and appearance, plus the controls that are not supported.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({}).strict(),
  handler: async (ctx) => {
    await assertStudio(ctx)
    const s = await getSite(ctx.container, ctx.tenantId!)
    const d = s.draft as any
    const { store_name: _n, logo_url: _l, logo_dark: _d, favicon_url: _f, ...tokens } = d.branding
    return { draft_revision: draftRevision(d), current: { ...tokens, footer_show_locations: d.footer?.show_locations !== false }, contrast_findings: brandingContrastIssues(d.branding), ...designCatalogue() }
  },
})

defineCapability({
  name: "website.design.update", title: "Change the website design",
  description: "Changes design settings in the website DRAFT only (nothing is published): palette, primary and secondary colours, approved fonts, type scale, button style, spacing, corner radius, header style, footer locations, animation level, appearance or an industry preset (design only; content is kept). Read website.design.get first and pass its draft_revision as if_revision (409 revision_conflict otherwise). A change that hides buttons or makes text hard to read is refused (400 draft_validation_failed). A draft preview link (website.preview_link) shows the result on reload.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: designInput,
  preview: async (ctx, i) => {
    const { normalized: _n, ...r } = await outcome(ctx, i)
    return r
  },
  handler: async (ctx, i) => {
    const r = await outcome(ctx, i)
    if (!r.valid) throw new FouladError("invalid_input", "The design change did not pass validation", { reason: "draft_validation_failed", issues: r.issues, warnings: r.warnings })
    const assisted = effectiveAssistedBy(ctx.actor)
    const saved = await updateDraft(ctx.container, ctx.tenantId!, r.normalized!, undefined, i.if_revision, { ...changedBy(ctx), ...(assisted ? { assisted_by: assisted } : {}) })
    return { changes: r.changes, warnings: r.warnings, draft_revision: saved.revision, published: false }
  },
})
