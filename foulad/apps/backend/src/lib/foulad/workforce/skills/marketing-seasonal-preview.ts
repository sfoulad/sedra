import { defineSkill } from "../engine"
import { fact } from "../advice"
import { APPROXIMATE_NOTE, isApproximate, momentOf } from "../marketing-moments"
import { mkadvice, mkbreach, mknotice } from "../marketing-kit"
import type { Breach } from "../types"

/**
 * Noor: a seasonal moment is close and nothing is prepared yet (Bahrain National Day, Ramadan, Eid, White Friday ...). Dates and names
 * come from the Commerce Calendar (Hijri dates are labelled approximate), the proposal from the daily campaign opportunity job
 * (D6), so this never builds a second calendar. It prepares, for the person to run: a DRAFT campaign (from the open proposal, or from the
 * event's pack) and a DRAFT website announcement. Nothing is scheduled, published or discounted by Noor: the campaign preview link,
 * scheduling and website publishing follow as separate approvals (marketing.campaign_review, marketing.website_draft_review).
 * The announcement is never prepared over an announcement the website draft already has (it would overwrite the person's own wording, and
 * an unreadable draft counts as unknown): the advice then says the existing announcement is left as it is.
 * A moment the merchant dismissed is left alone. Silent when the calendar is not enabled.
 */
export default defineSkill({
  key: "marketing.seasonal_campaign_preview",
  version: "1.0.0",
  specialist: "marketing",
  kind: "monitor",
  title: { en: "Seasonal campaign preview", ar: "معاينة الحملة الموسمية" },
  description: {
    en: "When a national day, Ramadan, Eid or a shopping season is close and no campaign is prepared, it prepares a draft campaign and a draft storefront announcement for you to preview. It never schedules or publishes anything.",
    ar: "عندما يقترب يوم وطني أو رمضان أو العيد أو موسم تسوق ولا توجد حملة مجهّزة، يجهّز حملة مسودة وإعلانًا مسودة للمتجر لتعاينهما. لا يجدول ولا ينشر أي شيء.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة كل يوم." },
  covers: ["marketing.seasonal_campaign_preview@1"],
  params: {
    notice_days_before: { type: "integer", min: 3, max: 60, default: 14, label: { en: "Prepare this many days before", ar: "التجهيز قبل (أيام)" }, help: { en: "How early a moment is raised with a draft ready.", ar: "كم يومًا قبل الموعد يُنبَّه إليه مع مسودة جاهزة." } },
  },
  capabilities: ["calendar.upcoming", "campaigns.opportunities.list", "campaigns.list", "website.status", "website.get"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const up: any = await ctx.tryCall("calendar.upcoming", {})
    if (!up.ok) return { breaches: [], decision: { available: false } }
    const [opps, camps, site, web]: any[] = await Promise.all([ctx.tryCall("campaigns.opportunities.list", { status: ["open", "converted", "dismissed"] }), ctx.tryCall("campaigns.list", { limit: 100 }), ctx.tryCall("website.status", {}), ctx.tryCall("website.get", {})])
    const existing = web.ok ? web.data?.draft?.announcement : undefined
    const draftHasAnnouncement = !web.ok || !!(existing && (String(existing.en ?? "").trim() || String(existing.ar ?? "").trim()))
    const oppBy = new Map<string, any>((opps.ok ? opps.data?.opportunities ?? [] : []).map((o: any) => [o.occurrence_id, o]))
    const campaigns: any[] = camps.ok ? camps.data?.campaigns ?? [] : []
    const live = (c: any) => ["draft", "pending_approval", "scheduled", "active"].includes(c.state)
    const breaches: Breach[] = []
    const days = Number(ctx.params.notice_days_before)
    for (const it of up.data?.items ?? []) {
      const m = momentOf(it.event_key)
      if (!m || !it.occurrence_id || it.status === "cancelled" || it.days_until < 0 || it.days_until > days) continue
      const opp = oppBy.get(it.occurrence_id)
      if (opp?.status === "dismissed") continue
      if (campaigns.some((c) => c.occurrence_id === it.occurrence_id && live(c))) continue
      const approx = isApproximate(it)
      const name = { en: String(it.name?.en ?? it.name?.ar ?? m.key), ar: String(it.name?.ar ?? it.name?.en ?? m.key) }
      const range = it.starts_on === it.ends_on ? it.starts_on : `${it.starts_on} - ${it.ends_on}`
      const published = site.ok ? !!site.data?.published : null
      const ann = opp?.overlay?.announcement ?? m.greeting
      const announcement = { en: String(ann.en ?? m.greeting.en).slice(0, 90), ar: String(ann.ar ?? m.greeting.ar).slice(0, 90) }
      const pack = String(it.suggested_packs?.[0] ?? "")
      const [packId, packVer] = pack.split("@")
      const title = `${name.en}`.slice(0, 120)
      const first = opp?.status === "open"
        ? { id: "create_draft_campaign", label: { en: "Create the draft campaign", ar: "أنشئ الحملة المسودة" }, preview: { en: "Creates a DRAFT campaign from the proposal (announcement, banner, in-stock featured products). It is not scheduled and nothing changes on your store. You can rename it first.", ar: "ينشئ حملة مسودة من الاقتراح (إعلان ولافتة ومنتجات متوفرة). لا تُجدول ولا يتغير شيء في متجرك. يمكنك تغيير اسمها أولًا." }, capability: "campaigns.opportunities.convert", input: { id: opp.id, title }, requires_approval: false, target: { screen: "campaigns.list" } }
        : { id: "create_draft_campaign", label: { en: "Create the draft campaign", ar: "أنشئ الحملة المسودة" }, preview: { en: "Creates a DRAFT campaign for this moment with a short announcement. It is not scheduled and nothing changes on your store. You can rename it first.", ar: "ينشئ حملة مسودة لهذه المناسبة بإعلان قصير. لا تُجدول ولا يتغير شيء في متجرك. يمكنك تغيير اسمها أولًا." }, capability: "campaigns.create", input: { title, occurrence_id: it.occurrence_id, ...(packId && packVer && !opp ? { pack_id: packId, pack_version: Number(packVer) } : { overlay: { announcement } }) }, requires_approval: false, target: { screen: "campaigns.list" } }
      const prepared: any[] = [first]
      if (published && !draftHasAnnouncement) prepared.push({
        id: "draft_website_announcement", label: { en: "Draft the storefront announcement", ar: "جهّز إعلان المتجر كمسودة" },
        preview: { en: `Puts this announcement in your website DRAFT only: "${announcement.en}". Customers see nothing until you review the preview and approve publishing. Edit the wording in the draft.`, ar: `يضع هذا الإعلان في مسودة موقعك فقط: «${announcement.ar}». لا يرى العملاء شيئًا حتى تراجع المعاينة وتوافق على النشر. عدّل الصياغة في المسودة.` },
        capability: "website.update_draft", input: { patch: { announcement }, assisted_by: "template" }, requires_approval: false, target: { screen: "business.setup" },
      })
      const advice = mkadvice({
        what: { en: `${name.en} starts in ${it.days_until} days (${range}).`, ar: `${name.ar} بعد ${it.days_until} أيام (${range}).` },
        why: { en: `A prepared campaign and announcement let customers find your products in time.${approx ? ` ${APPROXIMATE_NOTE.en}` : ""}`, ar: `الحملة والإعلان المجهّزان يتيحان للعملاء الوصول إلى منتجاتك في الوقت المناسب.${approx ? ` ${APPROXIMATE_NOTE.ar}` : ""}` },
        recommend: { en: `Create the draft campaign, review its preview link, then approve scheduling yourself.${published && draftHasAnnouncement ? " Your website draft already has an announcement, so none is prepared; edit it in the draft if you want the seasonal wording." : ""}`, ar: `أنشئ الحملة المسودة وراجع رابط المعاينة ثم وافق بنفسك على الجدولة.${published && draftHasAnnouncement ? " مسودة موقعك فيها إعلان بالفعل، لذا لا يُجهَّز إعلان؛ عدّله في المسودة إن أردت الصياغة الموسمية." : ""}` },
        action: { en: "Open the Commerce Calendar.", ar: "افتح تقويم التجارة." }, target: { screen: "campaigns.list" },
        supporting: [fact("Dates", "التواريخ", `${range}${approx ? " (approximate / تقريبي)" : ""}`), fact("Days left", "الأيام المتبقية", String(it.days_until)), ...(opp ? [fact("Products proposed", "المنتجات المقترحة", String((opp.products ?? []).length))] : []), ...(opp?.offer ? [fact("Offer up to", "عرض حتى", `${opp.offer.up_to_pct}%`)] : []), ...(published === null ? [] : [fact("Website", "الموقع", published ? "live / منشور" : "not published / غير منشور")])],
        prepared,
      })
      breaches.push(mkbreach(`seasonal:${it.event_key}:${it.starts_on}`, "calendar_occurrence", it.occurrence_id, it.days_until <= 3 ? "warning" : "info", name.en, advice, {
        moment: { key: it.event_key, name, starts_on: it.starts_on, ends_on: it.ends_on, approximate: approx, status: it.status, days_until: it.days_until, window: { starts_at: it.starts_at, ends_at: it.ends_at, timezone: it.timezone } },
        preview_steps: [{ key: "draft", en: "Create the draft campaign and announcement", ar: "إنشاء الحملة والإعلان كمسودة" }, { key: "preview", en: "Open the preview link and check it on your phone", ar: "فتح رابط المعاينة وفحصه على هاتفك" }, { key: "approve", en: "Approve scheduling the campaign and publishing the website yourself", ar: "الموافقة بنفسك على جدولة الحملة ونشر الموقع" }],
        checklist: m.prepare,
      }))
    }
    return { breaches: breaches, decision: { available: true, moments_in_window: breaches.length } }
  },
  notice: mknotice({ en: "A seasonal moment is close", ar: "مناسبة موسمية قريبة" }, (n) => ({ en: `${n} seasonal moments are close`, ar: `${n} مناسبات موسمية قريبة` }), "warning"),
})
