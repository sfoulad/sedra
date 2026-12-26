/**
 * Website Studio section editor: pure, structured edits of the website DRAFT (website.editor.apply). The editor names
 * a section by its stable id and Core builds the new whole-key values, so a client cannot drop or reorder anything it
 * did not ask to. Nothing here saves or publishes; the capability validates the result and saves it with a revision check.
 *
 * Sign in, cart, checkout and the account pages are storefront chrome: no configuration path reaches them. What the
 * configuration can remove is the merchant's legal notices (footer and menu policy links, policy pages, policy text
 * sections), and `essentialViolations` refuses that.
 */
import crypto from "crypto"
import { z } from "zod"

/** The storefront's own test for a policy link (apps/storefront/src/nav.ts); a unit test keeps the two identical. */
export const POLICY = /(terms|privacy|refund|return|shipping|deliver(y|ies)-?polic|polic(y|ies)|cookie|legal|warranty|exchange)/i
export const POLICY_AR = /(الشروط|الخصوصية|الاسترجاع|الإرجاع|الاستبدال|سياسة|السياسات|الشحن|الضمان)/
/** Narrower, for headings: "Free returns" is marketing, "Privacy" or "Return policy" is a notice. */
const NOTICE = /(terms|privacy|cookie|consent|legal|polic(y|ies)|الشروط|الخصوصية|سياسة|السياسات)/i

const sectionId = z.string().min(1).max(60)
const slug = z.string().regex(/^[a-z0-9-]{1,60}$/)
const object = z.record(z.string(), z.unknown())

export const EditorOperation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), section: object, page: slug.optional(), index: z.number().int().min(0).max(30).optional() }).strict(),
  z.object({ op: z.literal("remove"), id: sectionId }).strict(),
  z.object({ op: z.literal("move"), id: sectionId, index: z.number().int().min(0).max(29) }).strict(),
  z.object({ op: z.literal("duplicate"), id: sectionId }).strict(),
  z.object({ op: z.literal("set_hidden"), id: sectionId, hidden: z.boolean() }).strict(),
  z.object({ op: z.literal("update"), id: sectionId, set: object }).strict(),
  z.object({ op: z.literal("set_navigation"), header: z.array(object).max(12).optional(), footer: z.array(object).max(20).optional() }).strict(),
  z.object({ op: z.literal("set_footer"), footer: object }).strict(),
  // Added with the design controls (additive): the announcement bar, and a section's presentation style (null clears a key).
  z.object({ op: z.literal("set_announcement"), text: object.nullable() }).strict(),
  z.object({ op: z.literal("set_style"), id: sectionId, style: z.object({ background: z.string().max(20).nullable().optional(), align: z.string().max(20).nullable().optional(), spacing: z.string().max(20).nullable().optional(), width: z.string().max(20).nullable().optional(), animation: z.string().max(20).nullable().optional() }).strict() }).strict(),
  // Undo and redo: put back the whole values an earlier call returned in `previous`.
  z.object({ op: z.literal("restore"), content: z.object({ announcement: object.nullable().optional(), home: object.optional(), pages: z.array(object).max(30).optional(), navigation: object.optional(), footer: object.optional() }).strict() }).strict(),
])
export type EditorOperationT = z.infer<typeof EditorOperation>

export const EDITED_KEYS = ["announcement", "home", "pages", "navigation", "footer"] as const

export class EditorError extends Error {
  code: "unknown_section" | "unknown_page" | "field_not_editable"
  operation: number
  constructor(code: EditorError["code"], message: string, operation: number) { super(message); this.code = code; this.operation = operation }
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null))
const newId = () => `sec_${crypto.randomBytes(5).toString("hex")}`

/** A section saved before ids existed is addressed by position: home-<index>, as the storefront renders it. */
export const sectionKey = (s: any, i: number, page?: string) => s?.id ?? `${page ?? "home"}-${i}`

function find(cfg: any, id: string, op: number): { list: any[]; i: number } {
  const lists: { page?: string; list: any[] }[] = [{ list: cfg.home?.sections ?? [] }, ...(cfg.pages ?? []).map((p: any) => ({ page: p.slug, list: p.sections }))]
  for (const { page, list } of lists) {
    const i = list.findIndex((s: any, n: number) => sectionKey(s, n, page) === id)
    if (i >= 0) return { list, i }
  }
  throw new EditorError("unknown_section", `There is no section "${id}" in the draft`, op)
}

/** Applies the operations to a copy of the draft, in order. The result still has to pass the website validation. */
export function applyOperations(draft: any, operations: EditorOperationT[]): any {
  let cfg = clone(draft)
  operations.forEach((o, n) => {
    switch (o.op) {
      case "add": {
        const list = o.page ? (cfg.pages ?? []).find((p: any) => p.slug === o.page)?.sections : cfg.home.sections
        if (!list) throw new EditorError("unknown_page", `There is no page "${o.page}"`, n)
        const s = { ...clone(o.section), id: newId() }
        list.splice(o.index ?? list.length, 0, s)
        return
      }
      case "remove": { const { list, i } = find(cfg, o.id, n); list.splice(i, 1); return }
      case "move": { const { list, i } = find(cfg, o.id, n); const [s] = list.splice(i, 1); list.splice(Math.min(o.index, list.length), 0, s); return }
      case "duplicate": {
        const { list, i } = find(cfg, o.id, n)
        const { id: _id, anchor: _anchor, ...copy } = clone(list[i])
        list.splice(i + 1, 0, { ...copy, id: newId() })
        return
      }
      case "set_hidden": { const { list, i } = find(cfg, o.id, n); if (o.hidden) list[i].hidden = true; else delete list[i].hidden; return }
      case "update": {
        const { list, i } = find(cfg, o.id, n)
        for (const [k, v] of Object.entries(o.set)) {
          if (k === "id" || k === "type" || k === "hidden" || k === "__proto__") throw new EditorError("field_not_editable", `"${k}" cannot be set here`, n)
          if (v === null) delete list[i][k]; else list[i][k] = v
        }
        return
      }
      case "set_navigation": {
        cfg.navigation = { header: [], footer: [], ...(cfg.navigation ?? {}), ...(o.header ? { header: clone(o.header) } : {}), ...(o.footer ? { footer: clone(o.footer) } : {}) }
        return
      }
      case "set_announcement": { cfg.announcement = o.text === null ? null : clone(o.text); return }
      case "set_style": {
        const { list, i } = find(cfg, o.id, n)
        const style: Record<string, unknown> = { ...(list[i].style ?? {}) }
        for (const [k, v] of Object.entries(o.style)) { if (v === null) delete style[k]; else if (v !== undefined) style[k] = v }
        if (Object.keys(style).length) list[i].style = style; else delete list[i].style
        return
      }
      case "set_footer": { cfg.footer = clone(o.footer); return }
      case "restore": { cfg = { ...cfg, ...clone(o.content) }; return }
    }
  })
  return cfg
}

const texts = (v: any): string[] => (v && typeof v === "object" ? [v.en, v.ar].filter((x): x is string => typeof x === "string") : [])
export const isPolicyLink = (n: any) => POLICY.test(String(n?.href ?? "")) || texts(n?.label).some((t) => POLICY.test(t) || POLICY_AR.test(t))
export const isPolicyPage = (p: any) => POLICY.test(String(p?.slug ?? "")) || texts(p?.title).some((t) => NOTICE.test(t))
export const isNoticeSection = (s: any) => s?.type === "text" && texts(s?.title).some((t) => NOTICE.test(t))

export type EssentialViolation = { code: "essential_link" | "essential_page" | "essential_section"; pointer: string; message: string }

/** Every language the link already had still reads the same and it still points at the same place. */
const sameLink = (was: any, now: any) => !!now && now.href === was.href && ["en", "ar"].every((l) => !was.label?.[l] || now.label?.[l] === was.label[l])

/** Legal notices present in `before` that `after` would remove, rewrite or hide. Adding and reordering stay free. */
export function essentialViolations(before: any, after: any): EssentialViolation[] {
  const out: EssentialViolation[] = []
  // The storefront shows the first link of each address, so the first one is the one that has to be unchanged.
  const first = (menu: "header" | "footer", href: string) => (after?.navigation?.[menu] ?? []).find((n: any) => n.href === href)
  for (const n of (before?.navigation?.footer ?? []).filter(isPolicyLink)) if (!sameLink(n, first("footer", n.href))) out.push({ code: "essential_link", pointer: "/navigation/footer", message: `The legal link ${n.href} cannot be removed or changed` })
  for (const n of (before?.navigation?.header ?? []).filter(isPolicyLink)) if (!sameLink(n, first("header", n.href) ?? first("footer", n.href))) out.push({ code: "essential_link", pointer: "/navigation/header", message: `The legal link ${n.href} cannot be removed or changed` })
  for (const p of (before?.pages ?? []).filter(isPolicyPage)) {
    const now = (after?.pages ?? []).find((x: any) => x.slug === p.slug)
    if (!now || JSON.stringify([now.title?.en, now.title?.ar]) !== JSON.stringify([p.title?.en, p.title?.ar])) out.push({ code: "essential_page", pointer: "/pages", message: `The legal page "${p.slug}" cannot be removed or renamed` })
    else if (p.sections.some((s: any) => !s.hidden) && !now.sections.some((s: any) => !s.hidden)) out.push({ code: "essential_page", pointer: "/pages", message: `The legal page "${p.slug}" cannot be left empty or hidden` })
  }
  const visible = (cfg: any) => [...(cfg?.home?.sections ?? []), ...(cfg?.pages ?? []).flatMap((p: any) => p.sections)].filter((s: any) => !s.hidden && isNoticeSection(s))
  const now = visible(after)
  for (const s of visible(before)) if (!now.some((x: any) => (s.id ? x.id === s.id : JSON.stringify(x) === JSON.stringify(s)))) out.push({ code: "essential_section", pointer: "/home/sections", message: "A legal notice section cannot be removed or hidden" })
  return out
}

/** The top-level keys an edit changed, so only those are validated and saved. */
export const changedKeys = (before: any, after: any) => EDITED_KEYS.filter((k) => JSON.stringify(before?.[k] ?? null) !== JSON.stringify(after?.[k] ?? null))

/** Every `href` in a value. */
const hrefsOf = (value: unknown, out: string[] = []): string[] => {
  if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) k === "href" && typeof v === "string" ? out.push(v) : hrefsOf(v, out)
  return out
}

/** Links this edit introduces that a browser would read as another site: //host or anything with a backslash. */
export const newProtocolRelativeLinks = (before: unknown, patch: unknown): string[] => {
  const known = new Set(hrefsOf(before))
  return hrefsOf(patch).filter((h) => (/^\/[\/\\]/.test(h) || h.includes("\\")) && !known.has(h))
}

/** The operations website.editor.apply accepts, for website.schema part editor (additive). */
export const editorContract = () => ({
  version: 1,
  capability: "website.editor.apply",
  input: { if_revision: "required, from website.get draft_revision (409 revision_conflict with current_revision)", operations: "1 to 20, applied in order, all or nothing" },
  operations: {
    add: { fields: "section, page?, index?", note: "the new section gets a stable id" },
    remove: { fields: "id" },
    move: { fields: "id, index", note: "index-based: the accessible alternative to drag and drop" },
    duplicate: { fields: "id", note: "inserted after the original with a new id; the anchor is dropped" },
    set_hidden: { fields: "id, hidden" },
    update: { fields: "id, set", note: "id, type and hidden cannot be set here; null clears a field" },
    set_navigation: { fields: "header?, footer?" },
    set_footer: { fields: "footer" },
    set_announcement: { fields: "text ({ en, ar } or null)" },
    set_style: { fields: "id, style { background, align, spacing, width, animation }", note: "null clears a key; values are checked by the section schema" },
    restore: { fields: "content", note: "undo: the values an earlier call returned in previous" },
  },
  protected: "Legal notices cannot be removed or hidden (essential_element); sign in, cart and checkout are storefront code, not draft content.",
  studio: "Website Studio must be on for the business (website_studio_disabled otherwise).",
})
