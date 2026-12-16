import { defineSkill } from "../engine"
import { fact } from "../advice"
import { mkadvice, mkbreach, mknotice } from "../marketing-kit"
import type { Breach } from "../types"

/**
 * Noor: a draft campaign is waiting. Prepares the private preview link (24 hours, the published site with the campaign overlay) and
 * the scheduling approval for exactly the revision seen; an edit changes the revision and raises a fresh item. Noor never schedules:
 * scheduling is the sensitive campaigns.schedule the person approves.
 */
export default defineSkill({
  key: "marketing.campaign_review",
  version: "1.0.0",
  specialist: "marketing",
  kind: "monitor",
  title: { en: "Campaign ready for review", ar: "حملة جاهزة للمراجعة" },
  description: {
    en: "Tells you when a draft campaign is waiting, with a preview link to check it on your phone and the approval to schedule it. It never schedules a campaign by itself.",
    ar: "يبلّغك عند وجود حملة مسودة بانتظارك، مع رابط معاينة لتفحصها على هاتفك وموافقة جدولتها. لا يجدول أي حملة من تلقاء نفسه.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة كل يوم." },
  covers: ["marketing.campaign_review@1"],
  params: {
    after_hours: { type: "hours", min: 1, max: 168, default: 6, label: { en: "Wait after the last edit (hours)", ar: "الانتظار بعد آخر تعديل (ساعات)" }, help: { en: "A draft you are still editing is left alone for this long.", ar: "تُترك المسودة التي ما زلت تعدلها هذه المدة." } },
  },
  capabilities: ["campaigns.list"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const r: any = await ctx.tryCall("campaigns.list", { state: ["draft"], limit: 50 })
    if (!r.ok) return { breaches: [], decision: { available: false } }
    const breaches: Breach[] = []
    for (const c of r.data?.campaigns ?? []) {
      if (c.state !== "draft" || +new Date(c.ends_at) <= ctx.now.getTime()) continue
      if (ctx.now.getTime() - +new Date(c.updated_at ?? c.created_at) < Number(ctx.params.after_hours) * 36e5) continue
      const starts = String(c.starts_at).slice(0, 10), ends = String(c.ends_at).slice(0, 10)
      const advice = mkadvice({
        what: { en: `The campaign "${c.title}" is a draft (${starts} to ${ends}).`, ar: `الحملة «${c.title}» مسودة (${starts} إلى ${ends}).` },
        why: { en: "A draft shows nothing to customers; it only runs once you approve it.", ar: "المسودة لا تظهر للعملاء؛ ولا تعمل إلا بعد موافقتك." },
        recommend: { en: "Open the preview link, check it in English and Arabic on your phone, then approve scheduling.", ar: "افتح رابط المعاينة وافحصها بالعربية والإنجليزية على هاتفك ثم وافق على الجدولة." },
        action: { en: "Open the campaign.", ar: "افتح الحملة." }, target: { screen: "campaigns.list", id: c.id },
        supporting: [fact("Starts", "تبدأ", starts), fact("Ends", "تنتهي", ends), fact("Revision", "النسخة", String(c.revision))],
        prepared: [
          { id: "campaign_preview_link", label: { en: "Create a private preview link", ar: "أنشئ رابط معاينة خاصًا" }, preview: { en: "Creates a private link, valid for 24 hours, that shows your published website with this campaign. Nothing is scheduled or changed.", ar: "ينشئ رابطًا خاصًا صالحًا 24 ساعة يعرض موقعك المنشور مع هذه الحملة. لا يُجدول ولا يتغير شيء." }, capability: "campaigns.preview_link", input: { id: c.id }, requires_approval: false, target: { screen: "campaigns.list", id: c.id } },
          { id: "schedule_campaign", label: { en: "Approve and schedule this campaign", ar: "وافق على الحملة وجدولها" }, preview: { en: "Approves exactly this version of the campaign and schedules it for its dates. It is refused if the campaign changes first.", ar: "يوافق على هذه النسخة بالضبط من الحملة ويجدولها في موعدها. يُرفض إن تغيّرت الحملة قبل ذلك." }, capability: "campaigns.schedule", input: { id: c.id, if_revision: c.revision }, requires_approval: true, target: { screen: "campaigns.list", id: c.id } },
        ],
      })
      breaches.push(mkbreach(`campaign_review:${c.id}:${c.revision}`, "campaign", c.id, "info", String(c.title), advice, { campaign: { id: c.id, state: c.state, revision: c.revision, starts_at: c.starts_at, ends_at: c.ends_at } }))
    }
    return { breaches: breaches.slice(0, 10), decision: { available: true, drafts: breaches.length } }
  },
  notice: mknotice({ en: "A campaign is ready to review", ar: "حملة جاهزة للمراجعة" }, (n) => ({ en: `${n} campaigns are ready to review`, ar: `${n} حملات جاهزة للمراجعة` })),
})
