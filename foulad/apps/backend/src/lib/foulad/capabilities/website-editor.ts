import { z } from "zod"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { studioEnabled } from "../website-studio-access"
import { draftRevision, getSite, updateDraft } from "../website"
import { EditorError, EditorOperation, type EditorOperationT, applyOperations, changedKeys, essentialViolations, newProtocolRelativeLinks } from "../website-editor"
import { changedBy, draftOutcome, effectiveAssistedBy } from "./website"

/**
 * Website Studio section editor (ChatGPT and Claude widget): structured edits of the DRAFT. Publishing is not part of
 * it; it stays website.publish, an approval a person gives.
 */
type Input = { if_revision: string; operations: EditorOperationT[] }

/** Everything the save would do, without saving: revision, operations, legal notices and the website validation. */
async function plan(ctx: any, i: Input) {
  if (!(await studioEnabled(ctx.container, ctx.tenantId!))) throw new FouladError("forbidden", "Website Studio is not switched on for this business. Use website.update_draft.", { reason: "website_studio_disabled" })
  const site = await getSite(ctx.container, ctx.tenantId!)
  const revision = draftRevision(site.draft)
  if (i.if_revision !== revision) throw new FouladError("conflict", "The website draft changed since you read it. Read it again and reapply your change.", { reason: "revision_conflict", current_revision: revision })
  const before: any = site.draft
  let after: any
  try {
    after = applyOperations(before, i.operations)
  } catch (e) {
    if (e instanceof EditorError) throw new FouladError("invalid_input", e.message, { reason: e.code, operation: e.operation })
    throw e
  }
  const essential = essentialViolations(before, after)
  if (essential.length) throw new FouladError("invalid_input", essential[0].message, { reason: "essential_element", issues: essential })
  const keys = changedKeys(before, after)
  const patch = Object.fromEntries(keys.map((k) => [k, after[k]]))
  const links = newProtocolRelativeLinks(before, patch)
  if (links.length) throw new FouladError("invalid_input", "A link cannot start with // or contain a backslash", { reason: "link_not_allowed", issues: links })
  // Content safety, media, references and the schema run for every caller; API clients also get the AI rules.
  const v = await draftOutcome(ctx, { patch, if_revision: i.if_revision })
  if (!v.valid) throw new FouladError("invalid_input", "The website change did not pass validation", { reason: "draft_validation_failed", issues: v.issues, warnings: v.warnings })
  return { before, after, keys, patch: v.normalized_patch as Record<string, unknown>, warnings: v.warnings, revision }
}

const view = (draft: any) => ({ announcement: draft.announcement ?? null, home: draft.home, pages: draft.pages ?? [], navigation: draft.navigation, footer: draft.footer })

defineCapability({
  name: "website.editor.apply",
  title: "Edit website sections in the draft",
  description: "Applies one or more structured edits to the website DRAFT: add, remove, move, duplicate, hide or show a section (addressed by its id from website.get), update a section's fields (heading, description, layout, products, category, banner images), set the header and footer menus, the footer, the announcement bar or a section's style, or restore the values an earlier call returned in `previous` (undo). if_revision (website.get draft_revision) is required; a concurrent edit is refused with revision_conflict. Legal notices (policy links, policy pages and notice sections) cannot be removed or hidden (essential_element), and sign in, cart and checkout are not part of the draft. Nothing is published: publishing is website.publish, which a person approves.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ if_revision: z.string().max(32), operations: z.array(EditorOperation).min(1).max(20) }).strict(),
  preview: async (ctx, i) => {
    const p = await plan(ctx, i)
    return { changes_keys: p.keys, warnings: p.warnings, ...view({ ...p.after, ...p.patch }) }
  },
  handler: async (ctx, i) => {
    const p = await plan(ctx, i)
    const previous = Object.fromEntries(p.keys.map((k) => [k, p.before[k] ?? (k === "pages" ? [] : k === "announcement" ? null : {})]))
    if (!p.keys.length) return { draft_revision: p.revision, changed_keys: [], previous, warnings: p.warnings, draft: view(p.before) }
    const assisted = effectiveAssistedBy(ctx.actor)
    const r = await updateDraft(ctx.container, ctx.tenantId!, p.patch, undefined, i.if_revision, { ...changedBy(ctx), ...(assisted ? { assisted_by: assisted } : {}) })
    return { draft_revision: r.revision, changed_keys: p.keys, previous, warnings: p.warnings, draft: view(r.site.draft) }
  },
})
