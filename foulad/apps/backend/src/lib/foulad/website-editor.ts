import crypto from "crypto"
import { z } from "zod"
import { Section } from "./website"
import type { DraftIssue } from "./apple-fm/safety"
import { TOKEN_GROUPS, tokenGroupOf, type TokenGroup } from "./website-design"
import { isLegalSlug } from "./website-mandatory"

/**
 * Website Studio editor: typed operations on the website draft and the comparison / accept / discard engine
 * (docs/contracts/website-editor.md). Everything here is PURE: operations turn the current draft into a patch of top-level
 * keys; the capabilities then send that patch through the one validator (validateDraft) and the one write path
 * (updateDraft). Nothing here validates or writes on its own.
 */
const sid = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/)
const slug = z.string().regex(/^[a-z0-9-]{1,60}$/)
const loc = z.object({ en: z.string().max(5000).optional(), ar: z.string().max(5000).optional() }).strict()
const NavItem = z.object({ id: sid.optional(), label: loc, href: z.string().max(500) }).strict()
const fields = z.record(z.string().max(60), z.unknown()).describe("Section fields, validated by the section schema (website.schema sections); null clears an optional field")
const scope = slug.optional().describe("Page slug; omit for the home page")

export const EDIT_OPS = [
  "section.add", "section.remove", "section.move", "section.duplicate", "section.update", "section.style", "section.visibility",
  "navigation.set", "footer.update", "announcement.set",
] as const

export const EditOp = z.discriminatedUnion("op", [
  z.object({ op: z.literal("section.add"), page: scope, type: z.string().max(40), fields: fields.optional(), index: z.number().int().min(0).max(30).optional(), after_id: sid.optional() }).strict(),
  z.object({ op: z.literal("section.remove"), id: sid }).strict(),
  z.object({ op: z.literal("section.move"), id: sid, to_index: z.number().int().min(0).max(29).optional(), direction: z.enum(["up", "down"]).optional(), steps: z.number().int().min(1).max(29).optional(), after_id: sid.optional() }).strict(),
  z.object({ op: z.literal("section.duplicate"), id: sid }).strict(),
  z.object({ op: z.literal("section.update"), id: sid, fields }).strict(),
  z.object({ op: z.literal("section.style"), id: sid, style: z.record(z.string().max(30), z.unknown()) }).strict(),
  z.object({ op: z.literal("section.visibility"), id: sid, hidden: z.boolean() }).strict(),
  z.object({ op: z.literal("navigation.set"), which: z.enum(["header", "footer"]), items: z.array(NavItem).max(20) }).strict(),
  z.object({ op: z.literal("footer.update"), fields: z.object({ text: loc.nullable().optional(), show_locations: z.boolean().optional() }).strict() }).strict(),
  z.object({ op: z.literal("announcement.set"), text: loc.nullable() }).strict(),
])
export type EditOpT = z.infer<typeof EditOp>

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x))
const RESERVED_FIELDS = new Set(["type", "id"])
const newId = () => `sec_${crypto.randomBytes(5).toString("hex")}`

type Where = { list: any[]; scope: string; index: number }
const findSection = (cfg: any, id: string): Where | null => {
  const home: any[] = cfg.home?.sections ?? []
  let i = home.findIndex((s) => s?.id === id)
  if (i >= 0) return { list: home, scope: "home", index: i }
  for (const p of cfg.pages ?? []) { i = (p.sections ?? []).findIndex((s: any) => s?.id === id); if (i >= 0) return { list: p.sections, scope: `page:${p.slug}`, index: i } }
  return null
}

export type OpResult = { op: string; index: number; id?: string; scope?: string; from_index?: number; to_index?: number; detail?: string }

/**
 * Applies the operations in order to a copy of the draft. Returns the patch (the changed top-level keys, whole) and one
 * result per operation, or issues (pointer /operations/<n>) when an operation cannot be applied; then nothing applies.
 * Field values are NOT judged here (that is the validator's job); only structure is: which section, which position.
 */
export function applyOperations(draft: any, ops: EditOpT[]): { patch: Record<string, unknown>; results: OpResult[]; issues: DraftIssue[] } {
  const cfg: any = clone(draft ?? {})
  cfg.home = cfg.home ?? { sections: [] }
  cfg.pages = cfg.pages ?? []
  cfg.navigation = cfg.navigation ?? { header: [], footer: [] }
  const touched = new Set<string>()
  const results: OpResult[] = []
  const issues: DraftIssue[] = []
  const bad = (i: number, code: string, message: string) => { issues.push({ pointer: `/operations/${i}`, code, message }) }
  const listFor = (page?: string): any[] | null => (!page ? cfg.home.sections : (cfg.pages.find((p: any) => p.slug === page)?.sections ?? null))
  const mark = (w: string) => touched.add(w === "home" ? "home" : "pages")

  ops.forEach((o, i) => {
    if (issues.length) return
    if (o.op === "section.add") {
      const list = listFor(o.page)
      if (!list) return bad(i, "scope_not_found", `The page "${o.page}" does not exist`)
      const bodyFields = o.fields ?? {}
      if ("id" in bodyFields || "type" in bodyFields) return bad(i, "operation_invalid", "Give the section type in type; the id is assigned by Core")
      const s: any = { ...bodyFields, type: o.type, id: newId() }
      let at = list.length
      if (o.after_id) { const k = list.findIndex((x) => x.id === o.after_id); if (k < 0) return bad(i, "section_not_found", `No section "${o.after_id}" on this page`); at = k + 1 } else if (o.index !== undefined) at = Math.min(o.index, list.length)
      list.splice(at, 0, s)
      mark(o.page ? "pages" : "home")
      results.push({ op: o.op, index: i, id: s.id, scope: o.page ? `page:${o.page}` : "home", to_index: at })
      return
    }
    if (o.op === "navigation.set") {
      cfg.navigation[o.which] = o.items.map((it) => ({ ...it }))
      touched.add("navigation"); results.push({ op: o.op, index: i, detail: o.which }); return
    }
    if (o.op === "footer.update") {
      const f: any = { ...(cfg.footer ?? { show_locations: true }) }
      for (const [k, v] of Object.entries(o.fields)) { if (v === null) delete f[k]; else if (v !== undefined) f[k] = v }
      cfg.footer = f; touched.add("footer"); results.push({ op: o.op, index: i }); return
    }
    if (o.op === "announcement.set") { cfg.announcement = o.text; touched.add("announcement"); results.push({ op: o.op, index: i }); return }

    const w = findSection(cfg, o.id)
    if (!w) return bad(i, "section_not_found", `No section "${o.id}" in this website`)
    const { list, index } = w
    const s = list[index]
    mark(w.scope === "home" ? "home" : "pages")
    if (o.op === "section.remove") { list.splice(index, 1); results.push({ op: o.op, index: i, id: o.id, scope: w.scope, from_index: index }); return }
    if (o.op === "section.visibility") { if (o.hidden) s.hidden = true; else delete s.hidden; results.push({ op: o.op, index: i, id: o.id, scope: w.scope, detail: o.hidden ? "hidden" : "visible" }); return }
    if (o.op === "section.duplicate") {
      const copy = clone(s); copy.id = newId()
      if (copy.anchor) delete copy.anchor // an anchor is a link target and must stay unique
      list.splice(index + 1, 0, copy)
      results.push({ op: o.op, index: i, id: copy.id, scope: w.scope, from_index: index, to_index: index + 1, detail: `copy of ${o.id}` }); return
    }
    if (o.op === "section.update") {
      for (const k of Object.keys(o.fields)) if (RESERVED_FIELDS.has(k)) return bad(i, "section_type_immutable", `"${k}" of a section cannot be changed; add a new section instead`)
      for (const [k, v] of Object.entries(o.fields)) { if (v === null) delete s[k]; else Object.defineProperty(s, k, { value: v, enumerable: true, writable: true, configurable: true }) }
      results.push({ op: o.op, index: i, id: o.id, scope: w.scope, detail: Object.keys(o.fields).join(",") }); return
    }
    if (o.op === "section.style") {
      const st: any = { ...(s.style ?? {}) }
      for (const [k, v] of Object.entries(o.style)) { if (v === null) delete st[k]; else Object.defineProperty(st, k, { value: v, enumerable: true, writable: true, configurable: true }) }
      if (Object.keys(st).length) s.style = st; else delete s.style
      results.push({ op: o.op, index: i, id: o.id, scope: w.scope, detail: Object.keys(o.style).join(",") }); return
    }
    if (o.op === "section.move") {
      const n = list.length
      let to: number
      if (o.to_index !== undefined) to = Math.min(o.to_index, n - 1)
      else if (o.direction) { const step = o.steps ?? 1; to = o.direction === "up" ? index - step : index + step; if (to < 0 || to > n - 1) return bad(i, "invalid_move", `The section is at position ${index} of ${n}; it cannot move ${o.direction} by ${step}`) }
      else if (o.after_id) { const k = list.findIndex((x) => x.id === o.after_id); if (k < 0) return bad(i, "section_not_found", `No section "${o.after_id}" on the same page`); if (o.after_id === o.id) return bad(i, "invalid_move", "A section cannot move after itself"); to = k < index ? k + 1 : k }
      else return bad(i, "operation_invalid", "Give to_index, direction (up or down) or after_id")
      const [x] = list.splice(index, 1); list.splice(to, 0, x)
      results.push({ op: o.op, index: i, id: o.id, scope: w.scope, from_index: index, to_index: to }); return
    }
  })
  if (issues.length) return { patch: {}, results: [], issues }
  const patch: Record<string, unknown> = {}
  for (const k of touched) patch[k] = cfg[k]
  return { patch, results, issues }
}

/* ------------------------------------------------------------------ comparison */

export type Change = {
  id: string; kind: "section" | "visibility" | "order" | "page" | "tokens" | "setting" | "navigation" | "theme"
  change: "added" | "removed" | "edited" | "reordered" | "visibility" | "changed"
  scope: string; label: string; summary: { en: string; ar: string }; fields?: string[]; token_group?: TokenGroup
  keys?: { key: string; from: unknown; to: unknown }[]; actionable: boolean; accepted?: boolean
}
const text = (x: any): string => x?.title?.en ?? x?.title?.ar ?? x?.text?.en ?? x?.text?.ar ?? x?.body?.en ?? x?.body?.ar ?? ""
const nm = (x: any) => { const t = text(x); return t ? `"${t.length > 40 ? `${t.slice(0, 37)}...` : t}" (${x.type})` : `${x.type}` }
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const SETTINGS = ["announcement", "seo", "contact", "social", "footer", "catalog"] as const

type Flat = { sec: Map<string, { s: any; scope: string }>; order: Map<string, string[]> }
const flatten = (cfg: any): Flat => {
  const sec = new Map<string, { s: any; scope: string }>(); const order = new Map<string, string[]>()
  const add = (scope: string, list: any[]) => { order.set(scope, list.map((s) => s.id ?? `${s.type}#`)); list.forEach((s, i) => sec.set(s.id ?? `${s.type}#${scope}${i}`, { s, scope })) }
  add("home", cfg?.home?.sections ?? [])
  for (const p of cfg?.pages ?? []) add(`page:${p.slug}`, p.sections ?? [])
  return { sec, order }
}
const stripHidden = (s: any) => { const { hidden: _h, ...r } = s ?? {}; return r }
const changedFields = (a: any, b: any) => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter((k) => k !== "hidden" && !same(a?.[k], b?.[k]))

/** Per-unit comparable value, used by compare, accept and discard (one definition of "a change"). */
export function unitValue(cfg: any, id: string): unknown {
  const [kind, rest] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)]
  if (kind === "section") return flatten(cfg).sec.has(rest) ? stripHidden(flatten(cfg).sec.get(rest)!.s) : null
  if (kind === "visibility") return flatten(cfg).sec.get(rest)?.s?.hidden === true
  if (kind === "order") return flatten(cfg).order.get(rest === "home" ? "home" : rest) ?? null
  if (kind === "page") { const p = (cfg?.pages ?? []).find((x: any) => x.slug === rest); return p ? { title: p.title, seo: p.seo ?? null } : null }
  if (kind === "tokens") { const keys = (TOKEN_GROUPS as any)[rest] as string[] | undefined; if (!keys) return null; return Object.fromEntries(keys.map((k) => [k, cfg?.branding?.[k] ?? null])) }
  if (kind === "setting") return cfg?.[rest] ?? null
  if (kind === "navigation") return cfg?.navigation?.[rest] ?? null
  return null
}

export function compareConfigs(from: any, to: any, opts: { max?: number; accepted?: Record<string, string>; hashOf?: (v: unknown) => string; fromTheme?: string | null; toTheme?: string | null } = {}) {
  const max = opts.max ?? 500
  const out: Change[] = []
  const push = (c: Omit<Change, "accepted" | "actionable"> & { actionable?: boolean }) => out.push({ actionable: true, ...c })
  const a = flatten(from), b = flatten(to)
  const pagesA = new Map<string, any>((from?.pages ?? []).map((p: any) => [p.slug, p])), pagesB = new Map<string, any>((to?.pages ?? []).map((p: any) => [p.slug, p]))
  // pages added or removed as a whole are one change each (their sections are not listed again)
  const wholePage = (scope: string) => scope.startsWith("page:") && (!pagesA.has(scope.slice(5)) || !pagesB.has(scope.slice(5)))
  for (const [slug, p] of pagesB) if (!pagesA.has(slug)) push({ id: `page:${slug}`, kind: "page", change: "added", scope: `page:${slug}`, label: p.title?.en ?? p.title?.ar ?? slug, summary: { en: `The page "${p.title?.en ?? slug}" was added with ${(p.sections ?? []).length} section(s).`, ar: `تمت إضافة الصفحة "${p.title?.ar ?? p.title?.en ?? slug}" وفيها ${(p.sections ?? []).length} قسم.` } })
  for (const [slug, p] of pagesA) if (!pagesB.has(slug)) push({ id: `page:${slug}`, kind: "page", change: "removed", scope: `page:${slug}`, label: p.title?.en ?? p.title?.ar ?? slug, summary: { en: `The page "${p.title?.en ?? slug}" was removed${isLegalSlug(slug) ? " (it is a legal notice, publishing would be refused)" : ""}.`, ar: `تمت إزالة الصفحة "${p.title?.ar ?? p.title?.en ?? slug}".` } })
  for (const [slug, p] of pagesB) { const q = pagesA.get(slug); if (q && !same({ title: q.title, seo: q.seo }, { title: p.title, seo: p.seo })) push({ id: `page:${slug}`, kind: "page", change: "edited", scope: `page:${slug}`, label: p.title?.en ?? p.title?.ar ?? slug, summary: { en: `The title or search settings of the page "${p.title?.en ?? slug}" were edited.`, ar: `تم تعديل عنوان الصفحة أو إعدادات البحث "${p.title?.ar ?? p.title?.en ?? slug}".` } }) }
  for (const [id, { s, scope }] of b.sec) {
    if (wholePage(scope)) continue
    const o = a.sec.get(id)
    if (!o) { push({ id: `section:${id}`, kind: "section", change: "added", scope, label: nm(s), summary: { en: `Section ${nm(s)} was added${scope === "home" ? " to the home page" : ` to the page ${scope.slice(5)}`}.`, ar: `تمت إضافة القسم ${nm(s)}${scope === "home" ? " إلى الصفحة الرئيسية" : ` إلى الصفحة ${scope.slice(5)}`}.` } }); continue }
    const f = changedFields(o.s, s)
    if (f.length) push({ id: `section:${id}`, kind: "section", change: "edited", scope, label: nm(s), fields: f, summary: { en: `Section ${nm(s)} was edited: ${f.join(", ")}.`, ar: `تم تعديل القسم ${nm(s)}: ${f.join("، ")}.` } })
    if ((o.s.hidden === true) !== (s.hidden === true)) push({ id: `visibility:${id}`, kind: "visibility", change: "visibility", scope, label: nm(s), summary: s.hidden === true ? { en: `Section ${nm(s)} is now hidden from customers.`, ar: `أصبح القسم ${nm(s)} مخفيًا عن العملاء.` } : { en: `Section ${nm(s)} is now shown to customers.`, ar: `أصبح القسم ${nm(s)} ظاهرًا للعملاء.` } })
  }
  for (const [id, { s, scope }] of a.sec) if (!b.sec.has(id) && !wholePage(scope)) push({ id: `section:${id}`, kind: "section", change: "removed", scope, label: nm(s), summary: { en: `Section ${nm(s)} was removed${scope === "home" ? " from the home page" : ` from the page ${scope.slice(5)}`}.`, ar: `تمت إزالة القسم ${nm(s)}${scope === "home" ? " من الصفحة الرئيسية" : ` من الصفحة ${scope.slice(5)}`}.` } })
  for (const [scope, ids] of b.order) {
    if (wholePage(scope)) continue
    const prev = a.order.get(scope) ?? []
    const common = (xs: string[], ys: string[]) => xs.filter((x) => ys.includes(x))
    if (!same(common(prev, ids), common(ids, prev))) push({ id: `order:${scope}`, kind: "order", change: "reordered", scope, label: scope, summary: { en: `The order of the sections on ${scope === "home" ? "the home page" : `the page ${scope.slice(5)}`} changed.`, ar: `تغيّر ترتيب الأقسام في ${scope === "home" ? "الصفحة الرئيسية" : `الصفحة ${scope.slice(5)}`}.` } })
  }
  for (const g of Object.keys(TOKEN_GROUPS) as TokenGroup[]) {
    const keys = (TOKEN_GROUPS[g] as readonly string[]).filter((k) => !same(from?.branding?.[k], to?.branding?.[k])).map((k) => ({ key: k, from: from?.branding?.[k] ?? null, to: to?.branding?.[k] ?? null }))
    if (keys.length) push({ id: `tokens:${g}`, kind: "tokens", change: "changed", scope: "design", token_group: g, label: g, keys, summary: { en: `Design ${g} changed: ${keys.map((k) => k.key).join(", ")}.`, ar: `تغيّر تصميم ${g}: ${keys.map((k) => k.key).join("، ")}.` } })
  }
  for (const k of Object.keys(to?.branding ?? {}).concat(Object.keys(from?.branding ?? {}))) if (!tokenGroupOf(k) && !same(from?.branding?.[k], to?.branding?.[k]) && !out.some((c) => c.id === `tokens:other` )) push({ id: "tokens:other", kind: "tokens", change: "changed", scope: "design", label: "other", actionable: false, summary: { en: "Other design settings changed.", ar: "تغيّرت إعدادات تصميم أخرى." } })
  for (const k of SETTINGS) if (!same(from?.[k], to?.[k])) push({ id: `setting:${k}`, kind: "setting", change: "changed", scope: "settings", label: k, summary: { en: `The ${k} settings changed.`, ar: `تغيّرت إعدادات ${k}.` } })
  for (const w of ["header", "footer"] as const) if (!same(from?.navigation?.[w], to?.navigation?.[w])) push({ id: `navigation:${w}`, kind: "navigation", change: "changed", scope: "navigation", label: w, summary: { en: `The ${w} navigation changed (${(to?.navigation?.[w] ?? []).length} link(s) now).`, ar: `تغيّرت قائمة ${w === "header" ? "الرأس" : "التذييل"} (${(to?.navigation?.[w] ?? []).length} رابط).` } })
  if (opts.fromTheme && opts.toTheme && opts.fromTheme !== opts.toTheme) push({ id: "theme", kind: "theme", change: "changed", scope: "theme", label: `${opts.fromTheme} -> ${opts.toTheme}`, actionable: false, summary: { en: `The theme changed from ${opts.fromTheme} to ${opts.toTheme}.`, ar: `تغيّر القالب من ${opts.fromTheme} إلى ${opts.toTheme}.` } })
  const total = out.length
  const list = out.slice(0, max)
  if (opts.accepted && opts.hashOf) for (const c of list) c.accepted = c.actionable && opts.accepted[c.id] === opts.hashOf(unitValue(to, c.id))
  const counts: Record<string, number> = {}
  for (const c of out) counts[c.change] = (counts[c.change] ?? 0) + 1
  const parts = Object.entries(counts).map(([k, n]) => `${n} ${k}`)
  return { has_changes: total > 0, total, truncated: total > max, counts, summary: { en: total ? `${total} change(s): ${parts.join(", ")}.` : "No differences.", ar: total ? `${total} تغيير: ${parts.join("، ")}.` : "لا توجد فروقات." }, changes: list }
}

/* ------------------------------------------------------------------ discard one change */

/** Reverts one change of `draft` to its value in `base`. Returns false when the id is unknown or not revertible. */
export function revertUnit(draft: any, base: any, id: string): boolean {
  const kind = id.slice(0, id.indexOf(":")), rest = id.slice(id.indexOf(":") + 1)
  draft.home = draft.home ?? { sections: [] }; draft.pages = draft.pages ?? []
  if (kind === "setting") { if (!(SETTINGS as readonly string[]).includes(rest)) return false; if (base?.[rest] === undefined) delete draft[rest]; else draft[rest] = clone(base[rest]); return true }
  if (kind === "navigation") { if (rest !== "header" && rest !== "footer") return false; draft.navigation = { ...(draft.navigation ?? { header: [], footer: [] }), [rest]: clone(base?.navigation?.[rest] ?? []) }; return true }
  if (kind === "tokens") {
    const keys = (TOKEN_GROUPS as any)[rest] as string[] | undefined; if (!keys) return false
    draft.branding = { ...(draft.branding ?? {}) }
    for (const k of keys) { if (base?.branding?.[k] === undefined) delete draft.branding[k]; else draft.branding[k] = clone(base.branding[k]) }
    return true
  }
  if (kind === "page") {
    const i = draft.pages.findIndex((p: any) => p.slug === rest), bp = (base?.pages ?? []).find((p: any) => p.slug === rest)
    if (i >= 0 && !bp) { draft.pages.splice(i, 1); return true }
    if (i < 0 && bp) { draft.pages.push(clone(bp)); return true }
    if (i >= 0 && bp) { draft.pages[i] = { ...draft.pages[i], title: clone(bp.title), ...(bp.seo === undefined ? {} : { seo: clone(bp.seo) }) }; if (bp.seo === undefined) delete draft.pages[i].seo; return true }
    return false
  }
  const listOf = (cfg: any, scope: string): any[] | null => (scope === "home" ? cfg?.home?.sections ?? null : (cfg?.pages ?? []).find((p: any) => p.slug === scope.slice(5))?.sections ?? null)
  if (kind === "order") {
    const dl = listOf(draft, rest), bl = listOf(base, rest); if (!dl || !bl) return false
    const pos = new Map(bl.map((s: any, i: number) => [s.id, i])); const common = dl.filter((s) => pos.has(s.id)).sort((x, y) => pos.get(x.id)! - pos.get(y.id)!)
    let k = 0; for (let i = 0; i < dl.length; i++) if (pos.has(dl[i].id)) dl[i] = common[k++]
    return true
  }
  if (kind === "section" || kind === "visibility") {
    const dw = findSection(draft, rest), bw = findSection(base, rest)
    if (kind === "visibility") { if (!dw || !bw) return false; if (bw.list[bw.index].hidden === true) dw.list[dw.index].hidden = true; else delete dw.list[dw.index].hidden; return true }
    if (dw && !bw) { dw.list.splice(dw.index, 1); return true }
    if (dw && bw) { const hid = dw.list[dw.index].hidden; const v = clone(stripHidden(bw.list[bw.index])); if (hid === true) v.hidden = true; dw.list[dw.index] = v; return true }
    if (!dw && bw) {
      const target = listOf(draft, bw.scope); if (!target) return false
      const prevId = bw.list[bw.index - 1]?.id; const at = prevId ? target.findIndex((s: any) => s.id === prevId) + 1 : 0
      target.splice(at, 0, clone(bw.list[bw.index])); return true
    }
  }
  return false
}

/** The machine-readable editor contract (website.schema part "editor"). */
export function editorContract() {
  return {
    version: 1,
    write_path: "Every operation builds a patch of whole top-level keys and goes through the one validator (website.validate_draft rules) and the one draft write (website.update_draft's). Nothing is published.",
    capabilities: { edit: "website.edit", design: "website.design.apply", contrast: "website.contrast_check", history: "website.draft.history", undo: "website.draft.undo", redo: "website.draft.redo", compare: "website.compare", accept: "website.changes.accept", discard: "website.changes.discard" },
    operations: {
      "section.add": "page?, type, fields?, index? | after_id?  (a new section id is returned)",
      "section.remove": "id", "section.move": "id + one of to_index | direction (up|down) + steps? | after_id  (index-based moves are the accessible alternative to drag and drop)",
      "section.duplicate": "id (inserted after the original, new id, anchor dropped)", "section.update": "id, fields (headings, descriptions, layout, product_ids, category_id; null clears an optional field)",
      "section.style": "id, style (background, align, spacing, width, animation: approved values only; null clears)", "section.visibility": "id, hidden",
      "navigation.set": "which (header|footer), items", "footer.update": "fields (text, show_locations)", "announcement.set": "text",
    },
    section_types: (Section.options as any[]).map((o) => String(o.shape.type.value)),
    concurrency: "if_revision is required on writes; a stale one is 409 revision_conflict with current_revision. The write itself is a compare-and-swap, so two editors that read the same revision can never both win.",
    history: { storage: "per draft, server side (not returned by website.get)", limit: 20, undo_redo: "move a cursor over the stack; the published website and its version history are never touched; a new edit drops the redo entries", stale: "undo or redo refuses with 409 history_stale when the draft was changed outside the stack" },
    change_ids: { "section:<id>": "added, removed or edited content of a section", "visibility:<id>": "shown or hidden", "order:home | order:page:<slug>": "section order", "page:<slug>": "page added, removed or its title and search settings", "tokens:<group>": Object.keys(TOKEN_GROUPS), "setting:<key>": [...SETTINGS], "navigation:header | navigation:footer": "links", theme: "informational, not actionable" },
  }
}
