import { defineSkill } from "../engine"
import { fact } from "../advice"
import { mkadvice, mkbreach, mknotice } from "../marketing-kit"
import type { Breach } from "../types"

/**
 * Noor: the website draft has changes that are not live. Prepares a private preview link of the draft and the publishing approval (the
 * existing website.publish approval). Noor never publishes. A draft that was never published belongs to the setup checklist (Khalid).
 */
/** Setting names as website.diff reports them, in both languages (so the English and Arabic text list the same changed parts). */
const SETTING: Record<string, { en: string; ar: string }> = {
  branding: { en: "branding", ar: "الهوية" }, announcement: { en: "announcement", ar: "الإعلان" }, seo: { en: "search settings", ar: "إعدادات البحث" }, contact: { en: "contact details", ar: "بيانات التواصل" },
  social: { en: "social links", ar: "روابط التواصل الاجتماعي" }, navigation: { en: "navigation", ar: "التنقل" }, footer: { en: "footer", ar: "التذييل" }, catalog: { en: "catalogue display", ar: "عرض الكتالوج" },
}

export default defineSkill({
  key: "marketing.website_draft_review",
  version: "1.0.0",
  specialist: "marketing",
  kind: "monitor",
  title: { en: "Website changes waiting", ar: "تغييرات الموقع بانتظارك" },
  description: {
    en: "Tells you when your website draft has changes that are not live yet, with a private preview link and the approval to publish. It never publishes by itself.",
    ar: "يبلّغك عندما تكون في مسودة موقعك تغييرات غير منشورة، مع رابط معاينة خاص وموافقة النشر. لا ينشر من تلقاء نفسه.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة كل يوم." },
  covers: ["marketing.website_draft_review@1"],
  params: {
    after_hours: { type: "hours", min: 1, max: 336, default: 24, label: { en: "Wait after the last edit (hours)", ar: "الانتظار بعد آخر تعديل (ساعات)" }, help: { en: "A draft you are still editing is left alone for this long.", ar: "تُترك المسودة التي ما زلت تعدلها هذه المدة." } },
  },
  capabilities: ["website.get", "website.diff"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const w: any = await ctx.tryCall("website.get", {})
    if (!w.ok || !w.data) return { breaches: [], decision: { available: false } }
    const d = w.data
    if (!d.has_unpublished_changes || !d.published_version) return { breaches: [], decision: { available: true, pending: false } }
    const at = d.draft_changed_by?.at ? +new Date(d.draft_changed_by.at) : null
    if (at && ctx.now.getTime() - at < Number(ctx.params.after_hours) * 36e5) return { breaches: [], decision: { available: true, pending: true, waiting: "recently_edited" } }
    const df: any = await ctx.tryCall("website.diff", {})
    const x = df.ok ? df.data ?? {} : {}
    const parts: { en: string; ar: string }[] = [...(x.settings ?? []).map((k: string) => SETTING[k] ?? { en: String(k), ar: String(k) }), ...((x.home?.added ?? []).length ? [{ en: "new sections", ar: "أقسام جديدة" }] : []), ...((x.home?.changed ?? []).length ? [{ en: "changed sections", ar: "أقسام معدّلة" }] : []), ...((x.pages?.added ?? []).length ? [{ en: "new pages", ar: "صفحات جديدة" }] : [])]
    const partsEn = parts.map((q) => q.en).join(", "), partsAr = parts.map((q) => q.ar).join("، ")
    const by = d.draft_changed_by?.type === "ai_assistant" || d.draft_changed_by?.type === "specialist" ? { en: "prepared for you", ar: "مجهّزة لك" } : { en: "made in the app", ar: "أُجريت في التطبيق" }
    const advice = mkadvice({
      what: { en: `Your website draft has changes that are not live (${by.en}${parts.length ? `: ${partsEn}` : ""}).`, ar: `في مسودة موقعك تغييرات غير منشورة (${by.ar}${parts.length ? `: ${partsAr}` : ""}).` },
      why: { en: "Customers still see the old version until you approve publishing.", ar: "ما زال العملاء يرون النسخة القديمة حتى توافق على النشر." },
      recommend: { en: "Open the preview link, check it on your phone in both languages, then approve publishing or discard the changes.", ar: "افتح رابط المعاينة وافحصه على هاتفك باللغتين ثم وافق على النشر أو تجاهل التغييرات." },
      action: { en: "Open the website.", ar: "افتح الموقع." }, target: { screen: "business.setup" },
      supporting: [fact("Live version", "النسخة المنشورة", String(d.published_version)), ...(parts.length ? [fact("Changed", "ما تغيّر", `${partsEn} / ${partsAr}`)] : [])],
      prepared: [
        { id: "website_preview_link", label: { en: "Create a private preview link", ar: "أنشئ رابط معاينة خاصًا" }, preview: { en: "Creates a private link, valid for 24 hours, that shows the draft exactly as customers would see it. Nothing is published.", ar: "ينشئ رابطًا خاصًا صالحًا 24 ساعة يعرض المسودة كما سيراها العملاء. لا يُنشر شيء." }, capability: "website.preview_link", input: {}, requires_approval: false, target: { screen: "business.setup" } },
        { id: "publish_website", label: { en: "Approve publishing", ar: "وافق على النشر" }, preview: { en: "Publishes the current draft as a new version visible to customers. Only approve after you have checked the preview.", ar: "ينشر المسودة الحالية كنسخة جديدة يراها العملاء. لا توافق إلا بعد فحص المعاينة." }, capability: "website.publish", input: { note: "Reviewed from Noor's notification" }, requires_approval: true, target: { screen: "business.setup" } },
      ],
    })
    return { breaches: [mkbreach(`website_draft:${d.draft_revision}`, "website_draft", String(d.draft_revision), "info", "website draft", advice, { changes: { settings: x.settings ?? [], home_added: (x.home?.added ?? []).length, home_changed: (x.home?.changed ?? []).length, pages_added: (x.pages?.added ?? []).length } })], decision: { available: true, pending: true } }
  },
  notice: mknotice({ en: "Website changes are waiting", ar: "تغييرات الموقع بانتظارك" }, (n) => ({ en: `${n} website drafts are waiting`, ar: `${n} مسودات موقع بانتظارك` })),
})
