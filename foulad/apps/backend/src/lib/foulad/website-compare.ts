/**
 * Before-and-after comparison of two website snapshots (Website Studio): one entry per change, in plain language (en, ar),
 * and the reverse of a single change. Pure: no database, no writes. website.diff returns the changes;
 * website.discard_draft with a change_id applies the reverse to the DRAFT only.
 */
export type SiteSnapshot = { theme_id: string; config: any }
export type Localized = { en: string; ar: string }
export type SiteChange = {
  id: string
  area: "theme" | "token" | "setting" | "section" | "section_order" | "page"
  kind: "added" | "removed" | "changed" | "reordered"
  /** null is the home page (and site-wide settings); otherwise the page slug. */
  page: string | null
  section_id?: string
  section_type?: string
  /** Changed top-level fields of a section or page. */
  fields?: string[]
  /** Section ids whose position differs (section_order). */
  moved?: string[]
  before: unknown
  after: unknown
  summary: Localized
}

const SETTINGS: Record<string, Localized> = {
  announcement: { en: "Announcement", ar: "الإعلان" },
  seo: { en: "Search and sharing text", ar: "نص محركات البحث والمشاركة" },
  contact: { en: "Contact details", ar: "بيانات التواصل" },
  social: { en: "Social links", ar: "روابط التواصل الاجتماعي" },
  navigation: { en: "Navigation menus", ar: "قوائم التنقل" },
  footer: { en: "Footer", ar: "تذييل الموقع" },
  catalog: { en: "Sold-out product display", ar: "عرض المنتجات النافدة" },
}
/** Branding keys that are identity, not design tokens. */
const IDENTITY: Record<string, Localized> = {
  store_name: { en: "Store name", ar: "اسم المتجر" },
  logo_url: { en: "Logo", ar: "الشعار" },
  logo_dark: { en: "Logo for dark backgrounds", ar: "شعار الخلفيات الداكنة" },
  favicon_url: { en: "Browser icon", ar: "أيقونة المتصفح" },
}
/** Design tokens. colors and header are compared leaf by leaf; every other token (gradient included) as one value. */
const TOKENS: Record<string, Localized> = {
  "colors.primary": { en: "Primary colour", ar: "اللون الأساسي" },
  "colors.accent": { en: "Accent colour", ar: "لون التمييز" },
  "colors.background": { en: "Background colour", ar: "لون الخلفية" },
  "colors.surface": { en: "Card colour", ar: "لون البطاقات" },
  "colors.text": { en: "Text colour", ar: "لون النص" },
  "colors.muted": { en: "Secondary text colour", ar: "لون النص الثانوي" },
  radius: { en: "Corner roundness", ar: "استدارة الزوايا" },
  font_latin: { en: "English font", ar: "الخط الإنجليزي" },
  font_arabic: { en: "Arabic font", ar: "الخط العربي" },
  heading_font: { en: "Heading font", ar: "خط العناوين" },
  gradient: { en: "Gradient", ar: "التدرج اللوني" },
  button_style: { en: "Button shape", ar: "شكل الأزرار" },
  type_scale: { en: "Text size", ar: "حجم النص" },
  motion: { en: "Animation level", ar: "مستوى الحركة" },
  "header.style": { en: "Header style", ar: "نمط الترويسة" },
  "header.sticky": { en: "Header stays on screen", ar: "تثبيت الترويسة" },
  "header.centered": { en: "Centred header", ar: "توسيط الترويسة" },
  spacing: { en: "Space between sections", ar: "المسافة بين الأقسام" },
  art: { en: "Artwork set", ar: "مجموعة الرسومات" },
  appearance: { en: "Light or dark appearance", ar: "المظهر الفاتح أو الداكن" },
}
const SECTIONS: Record<string, Localized> = {
  hero: { en: "Hero", ar: "الواجهة الرئيسية" }, announcement: { en: "Announcement", ar: "الإعلان" },
  product_collection: { en: "Products", ar: "المنتجات" }, service_list: { en: "Services", ar: "الخدمات" },
  booking_cta: { en: "Booking", ar: "الحجز" }, text: { en: "Text", ar: "النص" }, image_banner: { en: "Image banner", ar: "لافتة صورة" },
  locations: { en: "Locations", ar: "المواقع" }, contact: { en: "Contact", ar: "التواصل" }, faq: { en: "Questions and answers", ar: "الأسئلة الشائعة" },
  gallery: { en: "Gallery", ar: "معرض الصور" }, features: { en: "Features", ar: "المزايا" }, split: { en: "Image and text", ar: "صورة ونص" },
  category_grid: { en: "Categories", ar: "التصنيفات" }, testimonials: { en: "Testimonials", ar: "آراء العملاء" }, cta_band: { en: "Call to action", ar: "دعوة للإجراء" },
}
const FIELDS: Record<string, Localized> = {
  title: { en: "title", ar: "العنوان" }, subtitle: { en: "subtitle", ar: "العنوان الفرعي" }, eyebrow: { en: "label above the title", ar: "النص فوق العنوان" },
  body: { en: "text", ar: "النص" }, text: { en: "text", ar: "النص" }, image_url: { en: "image", ar: "الصورة" }, image_mobile_url: { en: "phone image", ar: "صورة الهاتف" },
  image_alt: { en: "image description", ar: "وصف الصورة" }, alt: { en: "image description", ar: "وصف الصورة" }, images: { en: "images", ar: "الصور" },
  items: { en: "items", ar: "العناصر" }, cta: { en: "button", ar: "الزر" }, cta_secondary: { en: "second button", ar: "الزر الثاني" }, style: { en: "look", ar: "المظهر" },
  layout: { en: "layout", ar: "التخطيط" }, hidden: { en: "visibility", ar: "الظهور" }, seo: { en: "search text", ar: "نص محركات البحث" },
}

/** Key order never counts as a change (jsonb reorders object keys). */
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`
  if (v && typeof v === "object") return `{${Object.keys(v as any).filter((k) => (v as any)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(",")}}`
  return JSON.stringify(v ?? null)
}
const same = (a: unknown, b: unknown) => stable(a) === stable(b)
const kindOf = (before: unknown, after: unknown): SiteChange["kind"] => (before == null ? "added" : after == null ? "removed" : "changed")
const get = (o: any, path: string) => path.split(".").reduce((v, k) => v?.[k], o)
const short = (v: unknown) => (typeof v === "boolean" ? (v ? "on" : "off") : typeof v === "string" || typeof v === "number" ? String(v) : null)
const VERB: Record<SiteChange["kind"], Localized> = { added: { en: "added", ar: "أضيف" }, removed: { en: "removed", ar: "أزيل" }, changed: { en: "changed", ar: "تغيّر" }, reordered: { en: "reordered", ar: "أعيد ترتيبه" } }

function valueSummary(name: Localized, before: unknown, after: unknown): Localized {
  const a = short(before), b = short(after), kind = kindOf(before, after)
  // Values such as colour codes keep their left-to-right order inside an Arabic sentence.
  const ltr = (v: string) => `\u2066${v}\u2069`
  if (kind === "changed" && a !== null && b !== null) return { en: `${name.en} changed from ${a} to ${b}.`, ar: `تغيّر ${name.ar} من ${ltr(a)} إلى ${ltr(b)}.` }
  const tail = kind === "added" && b !== null ? b : null
  return { en: `${name.en} ${VERB[kind].en}${tail ? `: ${tail}` : ""}.`, ar: `${VERB[kind].ar}: ${name.ar}${tail ? ` (${ltr(tail)})` : ""}.` }
}

const sectionKey = (s: any, i: number): string => s.id ?? `${s.type}#${i}`
const keyed = (list: any[] | undefined) => new Map((list ?? []).map((s, i) => [sectionKey(s, i), s]))
const scope = (page: string | null) => (page === null ? "home" : `page/${page}`)
const where = (page: string | null): Localized => (page === null ? { en: "the home page", ar: "الصفحة الرئيسية" } : { en: `the "${page}" page`, ar: `صفحة "${page}"` })
const fieldsOf = (a: any, b: any, skip: string[] = []) => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter((k) => !skip.includes(k) && !same(a?.[k], b?.[k]))

function sectionSummary(s: any, page: string | null, kind: SiteChange["kind"], fields: string[]): Localized {
  const type = SECTIONS[s.type] ?? { en: s.type, ar: s.type }
  const t = s.title ?? s.text
  const named = (lang: "en" | "ar") => (t?.[lang] ?? t?.en ?? t?.ar ? ` "${String(t?.[lang] ?? t?.en ?? t?.ar).slice(0, 60)}"` : "")
  const names = (lang: "en" | "ar") => fields.map((f) => FIELDS[f]?.[lang] ?? f).join(lang === "en" ? ", " : "، ")
  const w = where(page)
  if (kind === "changed") return { en: `${type.en} section${named("en")} on ${w.en}: ${names("en")} changed.`, ar: `قسم ${type.ar}${named("ar")} في ${w.ar}: تغيّر ${names("ar")}.` }
  return { en: `${type.en} section${named("en")} ${VERB[kind].en} ${kind === "removed" ? "from" : "to"} ${w.en}.`, ar: `${VERB[kind].ar} قسم ${type.ar}${named("ar")} ${kind === "removed" ? "من" : "إلى"} ${w.ar}.` }
}

function sectionChanges(page: string | null, before: any[], after: any[]): SiteChange[] {
  const a = keyed(before), b = keyed(after), out: SiteChange[] = []
  const entry = (key: string, x: any, y: any) => {
    const s = y ?? x, kind = kindOf(x, y), fields = x && y ? fieldsOf(x, y, ["id"]) : undefined
    out.push({ id: `section:${scope(page)}:${key}`, area: "section", kind, page, section_id: key, section_type: s.type, ...(fields ? { fields } : {}), before: x ?? null, after: y ?? null, summary: sectionSummary(s, page, kind, fields ?? []) })
  }
  for (const [k, y] of b) if (!a.has(k) || !same(a.get(k), y)) entry(k, a.get(k), y)
  for (const [k, x] of a) if (!b.has(k)) entry(k, x, undefined)
  const was = [...a.keys()].filter((k) => b.has(k)), is = [...b.keys()].filter((k) => a.has(k))
  if (!same(was, is)) {
    const w = where(page)
    out.push({ id: `section_order:${scope(page)}`, area: "section_order", kind: "reordered", page, moved: is.filter((k, i) => was[i] !== k), before: was, after: is, summary: { en: `Sections on ${w.en} are in a different order.`, ar: `تغيّر ترتيب الأقسام في ${w.ar}.` } })
  }
  return out
}

const pageMeta = (p: any) => ({ title: p?.title, seo: p?.seo })

/** Every difference from `before` (published) to `after` (draft), in display order. */
export function compareSites(before: SiteSnapshot, after: SiteSnapshot): SiteChange[] {
  const a = before.config ?? {}, b = after.config ?? {}
  const out: SiteChange[] = []
  const value = (id: string, area: "theme" | "token" | "setting", name: Localized, x: unknown, y: unknown) => {
    if (!same(x, y)) out.push({ id, area, kind: kindOf(x, y), page: null, before: x ?? null, after: y ?? null, summary: valueSummary(name, x, y) })
  }
  value("theme", "theme", { en: "Theme", ar: "القالب" }, before.theme_id, after.theme_id)
  for (const [path, name] of Object.entries(TOKENS)) value(`token:${path}`, "token", name, get(a.branding, path), get(b.branding, path))
  for (const [k, name] of Object.entries(IDENTITY)) value(`setting:branding.${k}`, "setting", name, a.branding?.[k], b.branding?.[k])
  for (const [k, name] of Object.entries(SETTINGS)) value(`setting:${k}`, "setting", name, a[k], b[k])
  out.push(...sectionChanges(null, a.home?.sections, b.home?.sections))

  const pa = new Map<string, any>((a.pages ?? []).map((p: any) => [p.slug, p])), pb = new Map<string, any>((b.pages ?? []).map((p: any) => [p.slug, p]))
  const page = (slug: string, x: any, y: any) => {
    const kind = kindOf(x, y), w = where(slug)
    out.push({ id: `page:${slug}`, area: "page", kind, page: slug, ...(x && y ? { fields: fieldsOf(pageMeta(x), pageMeta(y)) } : {}), before: x ?? null, after: y ?? null, summary: { en: `${w.en.replace(/^the/, "The")} was ${VERB[kind].en}.`, ar: `${VERB[kind].ar}: ${w.ar}.` } })
  }
  for (const [slug, y] of pb) {
    const x = pa.get(slug)
    if (!x) page(slug, undefined, y)
    else {
      if (!same(pageMeta(x), pageMeta(y))) page(slug, x, y)
      out.push(...sectionChanges(slug, x.sections, y.sections))
    }
  }
  for (const [slug, x] of pa) if (!pb.has(slug)) page(slug, x, undefined)
  return out
}

function setPath(o: any, path: string, v: unknown) {
  const [head, leaf] = path.split(".")
  if (leaf === undefined) {
    if (v === null) delete o[head]
    else o[head] = v
    return
  }
  o[head] = { ...(o[head] ?? {}) }
  setPath(o[head], leaf, v)
  if (!Object.keys(o[head]).length) delete o[head]
}

/**
 * The draft with exactly one change undone (the published value put back), or null when there is no such change. The
 * inputs are not modified. The caller validates the result against the site schema before saving it.
 */
export function revertChange(draft: SiteSnapshot, published: SiteSnapshot, changeId: string): SiteSnapshot | null {
  const change = compareSites(published, draft).find((c) => c.id === changeId)
  if (!change) return null
  const next: SiteSnapshot = JSON.parse(JSON.stringify(draft))
  const config = next.config
  const original: any = JSON.parse(JSON.stringify(published.config ?? {}))
  const was: any = change.before === null ? null : JSON.parse(JSON.stringify(change.before))
  if (change.area === "theme") next.theme_id = published.theme_id
  else if (change.area === "token") setPath((config.branding ??= {}), change.id.slice("token:".length), was)
  else if (change.area === "setting") {
    const key = change.id.slice("setting:".length)
    if (key.startsWith("branding.")) setPath((config.branding ??= {}), key.slice("branding.".length), was)
    else setPath(config, key, was)
  } else if (change.area === "page") {
    const slug = change.page!
    config.pages ??= []
    if (change.kind === "added") config.pages = config.pages.filter((p: any) => p.slug !== slug)
    else if (change.kind === "removed") config.pages.splice(Math.min((original.pages as any[]).findIndex((p) => p.slug === slug), config.pages.length), 0, was)
    else {
      const p = config.pages.find((x: any) => x.slug === slug)
      for (const k of ["title", "seo"]) setPath(p, k, was[k] ?? null)
    }
  } else {
    const holder = change.page === null ? config.home : config.pages.find((p: any) => p.slug === change.page)
    const source: any[] = (change.page === null ? original.home : original.pages.find((p: any) => p.slug === change.page))?.sections ?? []
    const list: any[] = holder.sections
    const keys = list.map(sectionKey)
    if (change.area === "section_order") {
      // Shared sections take the published order; sections that exist only in the draft keep their place.
      const byKey = keyed(list), published = keyed(source)
      const order = [...published.keys()].filter((k) => byKey.has(k))
      holder.sections = list.map((s, i) => (published.has(keys[i]) ? byKey.get(order.shift()!) : s))
    } else {
      const at = keys.indexOf(change.section_id!)
      if (change.kind === "added") list.splice(at, 1)
      else if (change.kind === "changed") list[at] = was
      else {
        // After the nearest published neighbour that is still in the draft, else first.
        const sourceKeys = source.map(sectionKey)
        const previous = sourceKeys.slice(0, sourceKeys.indexOf(change.section_id!)).reverse().find((k) => keys.includes(k))
        list.splice(previous === undefined ? 0 : keys.indexOf(previous) + 1, 0, was)
      }
    }
  }
  return next
}
