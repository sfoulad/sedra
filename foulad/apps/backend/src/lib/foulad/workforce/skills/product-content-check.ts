import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill, listOf } from "../text"
import { mkadvice, mkbreach, mkNotice, mktask, productLabel, suggestDescriptions } from "../marketing-kit"
import type { Breach } from "../types"

const PAGE = 100
const MAX_PAGES = 5
const VALIDATE_PER_RUN = 25

/**
 * Noor (marketing): product content quality (catalogue marketing.product_content_check@1). A published product with no photo, no (or a
 * very short) description or no Arabic text opens one episode. The notification lists the exact products (ids, current content,
 * photos) and every product carries its own target and prepared actions: a suggested English and Arabic description built only from
 * the product's recorded data (checked with catalog.products.validate_text) that the person edits and saves through
 * catalog.products.update, and an empty Arabic name only the person can write. It resolves when the product is fixed, unpublished or
 * deleted, so a fixed product is never reported again. Known defect fixed 2026-12: the notice used to carry no target, so the app
 * showed "notice only". Reads only; it never edits, writes or publishes a product and never invents a translation.
 */
export default defineSkill({
  key: "marketing.product_content_check",
  version: "2.0.0",
  specialist: "marketing",
  kind: "monitor",
  title: { en: "Product content check", ar: "فحص محتوى المنتجات" },
  description: {
    en: "Tells the team about published products that have no photo, no description or no Arabic text, lists exactly which ones, and prepares a suggested description from the product's own data for you to edit and save. It never edits a product by itself.",
    ar: "يبلّغ الفريق عن المنتجات المنشورة التي ليس لها صورة أو وصف أو نص عربي، ويحدد أيها بالضبط، ويجهّز وصفًا مقترحًا من بيانات المنتج نفسه لتعدّله وتحفظه. لا يعدّل أي منتج من تلقاء نفسه.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة كل يوم." },
  covers: ["marketing.product_content_check@1"],
  params: {
    check_images: { type: "boolean", default: true, label: { en: "Check for a photo", ar: "التحقق من وجود صورة" }, help: { en: "Flags published products without any photo.", ar: "ينبّه إلى المنتجات المنشورة التي لا صورة لها." } },
    check_description: { type: "boolean", default: true, label: { en: "Check for a description", ar: "التحقق من وجود وصف" }, help: { en: "Flags published products with no or a very short description.", ar: "ينبّه إلى المنتجات المنشورة التي لا وصف لها أو وصفها قصير جدًا." } },
    min_description_length: { type: "integer", min: 1, max: 500, default: 30, label: { en: "Shortest description (characters)", ar: "أقصر وصف (أحرف)" }, help: { en: "A description shorter than this counts as missing.", ar: "يُعدّ الوصف الأقصر من هذا العدد ناقصًا." } },
    check_translation: { type: "boolean", default: true, label: { en: "Check for Arabic text", ar: "التحقق من النص العربي" }, help: { en: "Flags published products with no Arabic name or description, but only when your business already uses Arabic (Arabic is your default language, or some products already have Arabic text).", ar: "ينبّه إلى المنتجات المنشورة بلا اسم أو وصف بالعربية، لكن فقط عندما تستخدم منشأتك العربية فعلًا (العربية لغتك الافتراضية أو لبعض المنتجات نص عربي)." } },
    max_new_per_run: { type: "integer", min: 1, max: 10, default: 6, label: { en: "New products per notification", ar: "منتجات جديدة في كل إشعار" }, help: { en: "At most this many products are raised at a time; the next ones follow as these are fixed.", ar: "يُنبَّه إلى هذا العدد كحد أقصى في كل مرة؛ وتتبعها منتجات أخرى كلما عولجت هذه." } },
  },
  capabilities: ["catalog.products.search", "catalog.products.validate_text"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const minLen = Number(ctx.params.min_description_length)
    const products: any[] = []
    let count = 0
    for (let p = 0; p < MAX_PAGES; p++) {
      const r: any = await ctx.call("catalog.products.search", { status: "published", limit: PAGE, offset: p * PAGE })
      products.push(...(r.products ?? []))
      count = Number(r.count ?? products.length)
      if ((r.products ?? []).length < PAGE) break
    }
    const open: Map<string, any> = typeof ctx.openEpisodes === "function" ? await ctx.openEpisodes() : new Map()
    // Arabic gaps are only judged where the business shows it uses Arabic: its default language is Arabic, or at least one product it
    // already has carries Arabic text. A catalogue with no Arabic at all is left quiet (no per-product nagging).
    const usesArabic = ctx.tenant?.default_locale === "ar" || products.some((p) => String(p.title_ar ?? "").trim() || String(p.description_ar ?? "").trim())
    const judgeArabic = !!ctx.params.check_translation && usesArabic
    const found: { p: any; noImage: boolean; noDesc: boolean; noAr: boolean; key: string }[] = []
    for (const p of products) {
      const noImage = !!ctx.params.check_images && !(p.images?.length) && !p.thumbnail
      const descLen = String(p.description ?? "").trim().length
      const noDesc = !!ctx.params.check_description && descLen < minLen
      // Only judged when the search reports the Arabic fields (a null is "none saved"; undefined is "not reported").
      const noAr = judgeArabic && p.title_ar !== undefined && (!p.title_ar || (descLen >= minLen && !p.description_ar))
      if (noImage || noDesc || noAr) found.push({ p, noImage, noDesc, noAr, key: `marketing.product_content:${p.id}` })
    }
    // Episodes already open stay open; at most max_new_per_run new ones are raised so each notification stays reviewable and every
    // prepared action stays tied to its own episode.
    const isOpen = (f: { key: string }) => open.has(f.key)
    const fresh = found.filter((f) => !isOpen(f)).sort((a, b) => Number(b.noDesc) + Number(b.noImage) + Number(b.noAr) - (Number(a.noDesc) + Number(a.noImage) + Number(a.noAr)) || String(a.p.id).localeCompare(String(b.p.id))).slice(0, Number(ctx.params.max_new_per_run))
    const breaches: Breach[] = []
    let validated = 0
    for (const f of [...found.filter(isOpen), ...fresh]) {
      const { p, noImage, noDesc, noAr } = f
      const label = productLabel(p)
      const missing = [...(noImage ? ["image"] : []), ...(noDesc ? ["description"] : []), ...(noAr ? ["arabic"] : [])]
      const current = { title: p.title ?? null, title_ar: p.title_ar ?? null, description: p.description ? String(p.description).slice(0, 400) : null, description_ar: p.description_ar ? String(p.description_ar).slice(0, 400) : null, thumbnail: p.thumbnail ?? null, images: (p.images ?? []).slice(0, 3), images_count: (p.images ?? []).length }
      if (isOpen(f)) {
        breaches.push({ subject_key: f.key, subject_type: "product", subject_id: p.id, severity: "info", data: { label, missing_image: noImage, missing_description: noDesc, missing_arabic: noAr, missing } })
        continue
      }
      // Suggestions come from the product's own recorded data and are checked before they are offered.
      const wantEn = noDesc
      const wantAr = noAr && !p.description_ar && !!p.title_ar
      let suggested: Record<string, string> = {}
      let warnings = 0
      const raw = (wantEn || wantAr) ? suggestDescriptions(p, String(ctx.tenant?.name ?? "")) : null
      const arText = wantAr ? raw?.description_ar ?? null : null
      if (raw && (wantEn || arText) && validated < VALIDATE_PER_RUN) {
        validated++
        const input: Record<string, unknown> = { id: p.id, ...(wantEn ? { description: raw.description } : {}), ...(arText ? { description_ar: arText } : {}) }
        const v: any = await ctx.tryCall("catalog.products.validate_text", input)
        if (v.ok && v.data?.valid && v.data.normalized_patch) {
          const { id: _id, ...patch } = v.data.normalized_patch
          suggested = Object.fromEntries(Object.entries(patch).filter(([k, x]) => (k === "description" || k === "description_ar") && typeof x === "string" && x)) as Record<string, string>
          warnings = (v.data.warnings ?? []).length
        }
      }
      const prepared = [] as any[]
      if (Object.keys(suggested).length) prepared.push({
        id: "improve_product_text", label: { en: "Save the suggested description", ar: "احفظ الوصف المقترح" },
        preview: { en: `Saves the ${Object.keys(suggested).length === 2 ? "English and Arabic descriptions" : suggested.description ? "English description" : "Arabic description"} shown, built from this product's own name, categories and options. You can edit the text first. Nothing else changes and the product stays as it is.`, ar: `${Object.keys(suggested).length === 2 ? "يحفظ الوصفين الإنجليزي والعربي المعروضين" : suggested.description ? "يحفظ الوصف الإنجليزي المعروض" : "يحفظ الوصف العربي المعروض"}، المعتمد على اسم المنتج وفئاته وخياراته. يمكنك تعديل النص أولًا. لا يتغير شيء آخر ويبقى المنتج كما هو.` },
        capability: "catalog.products.update", input: { id: p.id, ...suggested }, requires_approval: false, target: { screen: "catalog.products", id: p.id },
      })
      if (noAr && !p.title_ar) prepared.push({
        id: "add_arabic_name", label: { en: "Write the Arabic name", ar: "اكتب الاسم بالعربية" },
        preview: { en: "Opens a field for the Arabic product name. Sedra does not translate it for you: write it, then save.", ar: "يفتح حقلًا لاسم المنتج بالعربية. لا تترجمه سيدرا عنك: اكتبه ثم احفظ." },
        capability: "catalog.products.update", input: { id: p.id, title_ar: "" }, requires_approval: false, target: { screen: "catalog.products", id: p.id },
      })
      if (!prepared.length) prepared.push(mktask(ctx, { id: "complete_product_content", label: { en: "Add a task to complete this product", ar: "أضف مهمة لإكمال هذا المنتج" }, title: `Complete the content of ${label}`.slice(0, 160), detail: `Missing: ${missing.join(", ")}.`, target: { screen: "catalog.products", id: p.id } }))
      const gaps = { en: [noImage ? "a photo" : "", noDesc ? "a description" : "", noAr ? "Arabic text" : ""].filter(Boolean).join(", "), ar: [noImage ? "صورة" : "", noDesc ? "وصف" : "", noAr ? "نص عربي" : ""].filter(Boolean).join("، ") }
      const advice = mkadvice({
        what: { en: `${label} is published without ${gaps.en}.`, ar: `${label} منشور بلا ${gaps.ar}.` },
        why: { en: "Shoppers decide from the photo and the text, in their own language; a bare product page sells less.", ar: "يقرر المتسوق من الصورة والنص بلغته؛ وصفحة المنتج الناقصة تبيع أقل." },
        recommend: { en: "Review the suggested text, edit it if needed, and save it. Add a photo from the product page.", ar: "راجع النص المقترح وعدّله إن لزم ثم احفظه. وأضف صورة من صفحة المنتج." },
        action: { en: "Open the product.", ar: "افتح المنتج." }, target: { screen: "catalog.products", id: p.id },
        supporting: [fact("Photos", "الصور", String(current.images_count)), fact("Description length", "طول الوصف", String(descLen(p))), fact("Arabic name", "الاسم بالعربية", p.title_ar ? "yes / نعم" : "no / لا"), ...(warnings ? [fact("Text warnings", "ملاحظات على النص", String(warnings))] : [])],
        prepared,
      })
      breaches.push(mkbreach(`product_content:${p.id}`, "product", p.id, "info", label, advice, { missing_image: noImage, missing_description: noDesc, missing_arabic: noAr, missing, product: { id: p.id, ...current }, suggestion: Object.keys(suggested).length ? { ...suggested, warnings, source: "product_data" } : null }))
    }
    return { breaches, next_check_at: null, decision: { products_checked: products.length, products_total: count, truncated: count > products.length, needing_content: found.length, raised_now: fresh.length, suggestions_checked: validated } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    const rows = eps.map((e: any) => ({ id: String(e.subject_id), label: String(e.data?.label ?? e.subject_id), missing: (e.data?.missing ?? []) as string[], suggestion: e.data?.suggestion ?? null }))
    const names = listOf(rows.map((r) => r.label), 4)
    const n = (k: string) => rows.filter((r) => r.missing.includes(k)).length
    const [photo, desc, ar] = [n("image"), n("description"), n("arabic")]
    const batch = { total: rows.length, products: rows.slice(0, 20).map((r) => ({ id: r.id, label: r.label, missing: r.missing, suggested_description: r.suggestion?.description ?? null, suggested_description_ar: r.suggestion?.description_ar ?? null })), how: { en: "Each product has its own prepared action: review and save them one by one, or run them one after the other. Nothing is saved until you run it.", ar: "لكل منتج إجراء مجهّز خاص به: راجعها واحفظها واحدًا واحدًا أو نفّذها تباعًا. لا يُحفظ شيء حتى تنفذه." } }
    const out = mkNotice(
      { one: { en: "A product needs content", ar: "منتج يحتاج إلى محتوى" }, many: (k) => ({ en: `${k} products need content`, ar: `${k} منتجات تحتاج إلى محتوى` }) },
      eps, "info",
      { affected_products: rows.map((r) => ({ id: r.id, label: r.label, missing: r.missing })), batch_preview: batch, target: { screen: "catalog.products", id: rows.length === 1 ? rows[0].id : null, ...(rows.length > 1 ? { ids: rows.map((r) => r.id).slice(0, 50) } : {}) } },
    )
    if (!out) return null
    if (rows.length > 1) out.body = fill({ en: "{names}. Without a photo: {photo}. Without a description: {desc}. Without Arabic text: {ar}. Open the notification to review and save the prepared text for each.", ar: "{names}. بلا صورة: {photo}. بلا وصف: {desc}. بلا نص عربي: {ar}. افتح الإشعار لمراجعة النص المجهّز لكل منتج وحفظه." }, { names, photo, desc, ar })
    return out
  },
})

function descLen(p: any) { return String(p.description ?? "").trim().length }
