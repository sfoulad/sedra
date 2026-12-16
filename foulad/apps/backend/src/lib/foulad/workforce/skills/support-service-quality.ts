import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill } from "../text"
import { DAY, ago, loadConversations, sadvice, sbreach, snotice, stask } from "../support-kit"
import { loadFacts, summarize } from "../support-metrics"
import { isoWeek } from "../sales-kit"
import type { L10n } from "../types"

/**
 * Maryam (support): service-quality signals over the last 7 days, from the conversations' own history: median first-response time,
 * median resolution time and the reopen rate. One episode per ISO week listing the measures that miss their target; a measure with
 * fewer than `min_conversations` conversations behind it is not judged (silent without enough data, never a zero). The weekly figures
 * as a briefing are support.weekly_briefing. Prepared: a task to review the process; no message.
 */
export default defineSkill({
  key: "support.service_quality",
  version: "1.0.0",
  specialist: "support",
  kind: "monitor",
  title: { en: "Service quality", ar: "جودة الخدمة" },
  description: {
    en: "Watches your reply time, resolution time and how often conversations reopen over the last week, and tells you when one misses its target.",
    ar: "يراقب زمن ردّك وزمن الحل ومعدل إعادة فتح المحادثات خلال الأسبوع الأخير، ويبلّغك عندما يتجاوز أحدها هدفه.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["support.service_quality@1"],
  params: {
    first_response_hours: { type: "hours", min: 1, max: 72, default: 8, label: { en: "First reply target", ar: "هدف أول رد" }, help: { en: "The middle (median) time to the first reply should not exceed this.", ar: "ينبغي ألا يتجاوز الزمن الأوسط لأول رد هذه المدة." } },
    resolution_hours: { type: "hours", min: 4, max: 720, default: 72, label: { en: "Resolution target", ar: "هدف الحل" }, help: { en: "The middle (median) time to resolve should not exceed this.", ar: "ينبغي ألا يتجاوز الزمن الأوسط للحل هذه المدة." } },
    reopen_pct: { type: "percentage", min: 5, max: 100, default: 20, label: { en: "Reopen limit (%)", ar: "حد إعادة الفتح (%)" }, help: { en: "Share of finished conversations that came back should stay below this.", ar: "نسبة المحادثات المنتهية التي عادت يجب أن تبقى أقل من هذا." } },
    min_conversations: { type: "integer", min: 2, max: 50, default: 5, label: { en: "Minimum conversations", ar: "الحد الأدنى للمحادثات" }, help: { en: "A measure is judged only with at least this many conversations behind it.", ar: "لا يُحكم على مقياس إلا بوجود هذا العدد من المحادثات خلفه." } },
  },
  capabilities: ["support.conversations.list", "support.conversations.get"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const since = new Date(ctx.now.getTime() - 7 * DAY)
    const L = await loadConversations(ctx, { status: "all", since })
    if (!L) return { breaches: [], decision: { available: false } }
    const q = summarize(await loadFacts(ctx, L.rows), since, Number(ctx.params.first_response_hours))
    const min = Number(ctx.params.min_conversations)
    const misses: { key: string; line: L10n }[] = []
    if (q.responded >= min && q.median_first_response_hours !== null && q.median_first_response_hours > Number(ctx.params.first_response_hours)) misses.push({ key: "first_response", line: { en: `The middle first-reply time is ${ago(q.median_first_response_hours).en} (target ${ago(Number(ctx.params.first_response_hours)).en}).`, ar: `الزمن الأوسط لأول رد ${ago(q.median_first_response_hours).ar} (الهدف ${ago(Number(ctx.params.first_response_hours)).ar}).` } })
    if (q.resolved >= min && q.median_resolution_hours !== null && q.median_resolution_hours > Number(ctx.params.resolution_hours)) misses.push({ key: "resolution", line: { en: `The middle time to resolve is ${ago(q.median_resolution_hours).en} (target ${ago(Number(ctx.params.resolution_hours)).en}).`, ar: `الزمن الأوسط للحل ${ago(q.median_resolution_hours).ar} (الهدف ${ago(Number(ctx.params.resolution_hours)).ar}).` } })
    if (q.resolved >= min && q.reopen_pct !== null && q.reopen_pct > Number(ctx.params.reopen_pct)) misses.push({ key: "reopen", line: { en: `${q.reopen_pct}% of finished conversations came back (limit ${ctx.params.reopen_pct}%).`, ar: `${q.reopen_pct}% من المحادثات المنتهية عادت (الحد ${ctx.params.reopen_pct}%).` } })
    const decision = { ...q, misses: misses.map((m) => m.key), truncated: L.truncated }
    if (!misses.length) return { breaches: [], decision }
    const week = isoWeek(ctx.now)
    const advice = sadvice({
      what: { en: `Service quality missed its target this week: ${misses.map((m) => m.line.en).join(" ")}`, ar: `جودة الخدمة لم تبلغ هدفها هذا الأسبوع: ${misses.map((m) => m.line.ar).join(" ")}` },
      why: { en: "Slow replies and conversations that come back are what customers remember, and they drive refunds and bad reviews.", ar: "الردود البطيئة والمحادثات التي تعود هي ما يتذكره العملاء، وهي سبب الاستردادات والتقييمات السيئة." },
      recommend: { en: "Look at who answers first, which topics reopen, and whether a ready-made reply or an owner per conversation would help.", ar: "انظر من يجيب أولًا وأي المواضيع تُعاد فتحها، وهل يفيد رد جاهز أو مسؤول لكل محادثة." },
      action: { en: "Open the conversations.", ar: "افتح المحادثات." }, target: { screen: "support.conversations" },
      supporting: [fact("Conversations read", "المحادثات المقروءة", String(q.sample)), ...(q.median_first_response_hours !== null ? [fact("Middle first reply", "الزمن الأوسط لأول رد", ago(q.median_first_response_hours).en)] : []), ...(q.median_resolution_hours !== null ? [fact("Middle time to resolve", "الزمن الأوسط للحل", ago(q.median_resolution_hours).en)] : []), ...(q.reopen_pct !== null ? [fact("Came back", "عادت", `${q.reopen_pct}%`)] : [])].slice(0, 6),
      prepared: [stask(ctx, { id: "review_service_quality", label: { en: "Add a task to review support quality", ar: "أضف مهمة لمراجعة جودة الدعم" }, title: "Review customer support quality", detail: misses.map((m) => m.line.en).join(" "), priority: "normal", dueInDays: 3 })],
    })
    return { breaches: [sbreach(`service_quality:${week}`, "service_quality", week, "warning", "Service quality", advice, { week, quality: q })], decision }
  },
  notice: snotice({ en: "Support quality needs attention", ar: "جودة الدعم تحتاج انتباهًا" }, (n) => ({ en: `${n} support quality alerts`, ar: `${n} تنبيهات جودة الدعم` })),
})
