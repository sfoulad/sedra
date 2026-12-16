import { defineSkill } from "../engine"
import { fact } from "../advice"
import { mkadvice, mkbreach, mknotice, mktask } from "../marketing-kit"
import type { Breach } from "../types"

const dayMs = 864e5

/**
 * Noor: storefront appearance health of a website that is live: published a long time ago and never refreshed, a home page with no
 * hero or no product section, no search description. Never published or taken offline belongs to the setup checklist and the
 * continuity watch (Khalid), so it is not repeated here. Prepares a task only; fixing the website is done in the draft.
 */
export default defineSkill({
  key: "marketing.storefront_health",
  version: "1.0.0",
  specialist: "marketing",
  kind: "monitor",
  title: { en: "Storefront health", ar: "سلامة واجهة المتجر" },
  description: {
    en: "Checks your live website for a home page that has not been refreshed for months, missing main sections or no search description, and adds a task. It changes nothing.",
    ar: "يفحص موقعك المنشور بحثًا عن صفحة رئيسية لم تُحدَّث منذ أشهر أو أقسام رئيسية ناقصة أو غياب وصف البحث، ويضيف مهمة. لا يغيّر شيئًا.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة كل يوم." },
  covers: ["marketing.storefront_health@1"],
  params: {
    stale_days: { type: "integer", min: 30, max: 720, default: 90, label: { en: "Not refreshed for (days)", ar: "دون تحديث منذ (أيام)" }, help: { en: "A live website not republished for this long is flagged.", ar: "يُنبَّه إلى الموقع المنشور الذي لم يُنشر من جديد منذ هذه المدة." } },
  },
  capabilities: ["website.get"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const w: any = await ctx.tryCall("website.get", {})
    const d = w.ok ? w.data : null
    if (!d || !d.published_version || d.published_state === "unpublished" || d.published_state === "never_published") return { breaches: [], decision: { available: !!d, live: false } }
    const breaches: Breach[] = []
    const target = { screen: "business.setup" }
    const issue = (key: string, what: any, why: any, recommend: any, facts: any[], task: { title: string; detail: string }) => breaches.push(mkbreach(`storefront:${key}`, "website", key, "info", what.en, mkadvice({
      what, why, recommend, action: { en: "Open the website.", ar: "افتح الموقع." }, target, supporting: facts,
      prepared: [mktask(ctx, { id: `fix_${key}`, label: { en: "Add a task for this", ar: "أضف مهمة لهذا" }, title: task.title, detail: task.detail, target })],
    })))
    const age = d.published_at ? Math.floor((ctx.now.getTime() - +new Date(d.published_at)) / dayMs) : null
    if (age !== null && age >= Number(ctx.params.stale_days) && !d.has_unpublished_changes) issue("stale", { en: `Your website was last published ${age} days ago.`, ar: `آخر نشر لموقعك كان قبل ${age} يومًا.` }, { en: "A storefront that never changes looks abandoned, and seasonal moments and new products are missing from it.", ar: "المتجر الذي لا يتغير يبدو مهجورًا، وتغيب عنه المواسم والمنتجات الجديدة." }, { en: "Refresh the announcement, the featured products and the photos, then publish.", ar: "حدّث الإعلان والمنتجات المميزة والصور ثم انشر." }, [fact("Last published", "آخر نشر", String(d.published_at).slice(0, 10)), fact("Days ago", "قبل (أيام)", String(age))], { title: "Refresh the website", detail: `The website was last published ${age} days ago.` })
    const types = new Set((d.draft?.home?.sections ?? []).map((s: any) => s.type))
    const missing = [...(types.has("hero") ? [] : ["hero"]), ...(types.has("product_collection") || types.has("category_grid") ? [] : ["products"])]
    if (d.draft && missing.length) issue(`sections:${missing.join("+")}`, { en: `The home page has no ${missing.map((m) => (m === "hero" ? "main banner" : "products section")).join(" and no ")}.`, ar: `الصفحة الرئيسية بلا ${missing.map((m) => (m === "hero" ? "لافتة رئيسية" : "قسم منتجات")).join(" وبلا ")}.` }, { en: "Visitors land on the home page; without a banner or products they have nothing to start from.", ar: "يصل الزوار إلى الصفحة الرئيسية؛ وبدون لافتة أو منتجات لا يجدون ما يبدأون به." }, { en: "Add the missing section in the website draft and preview it.", ar: "أضف القسم الناقص في مسودة الموقع وعاينه." }, [fact("Missing", "الناقص", missing.join(", "))], { title: "Add the missing home page section", detail: `Missing: ${missing.join(", ")}.` })
    if (d.draft && !String(d.draft?.seo?.description ?? "").trim()) issue("seo", { en: "Your website has no search description.", ar: "ليس لموقعك وصف للبحث." }, { en: "Search results and shared links show this text; without it they show whatever comes first.", ar: "تعرض نتائج البحث والروابط المشاركة هذا النص؛ وبدونه يظهر أول ما يصادفها." }, { en: "Write one or two plain sentences about what you sell.", ar: "اكتب جملة أو جملتين بسيطتين عمّا تبيعه." }, [], { title: "Write the website search description", detail: "The website has no SEO description." })
    return { breaches, decision: { available: true, live: true, issues: breaches.length } }
  },
  notice: mknotice({ en: "Your storefront needs attention", ar: "واجهة متجرك تحتاج إلى اهتمام" }, (n) => ({ en: `${n} storefront points need attention`, ar: `${n} نقاط في واجهة المتجر تحتاج إلى اهتمام` })),
})
