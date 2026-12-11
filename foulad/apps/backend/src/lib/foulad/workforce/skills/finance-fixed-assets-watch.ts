import { defineSkill } from "../engine"
import { acct, daysBetween, erpReport, money, monthOf, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"

/**
 * Zain: fixed assets in the ledger with no depreciation recorded since they were bought. Whether depreciation should be posted
 * depends on the business's policy, so this is a question for the accountant, never a correction: the skill prepares a review task
 * only and never posts depreciation or acquires assets. Silent without a ledger or assets.
 */
export default defineSkill({
  key: "finance.fixed_assets_watch",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Fixed assets and depreciation", ar: "الأصول الثابتة والإهلاك" },
  description: {
    en: "Tells you once a month when equipment or other assets in your books show no depreciation since they were bought, so you can confirm that is intended. It never posts anything.",
    ar: "يبلّغك مرة شهريًا عندما تظهر معدات أو أصول في دفاترك دون إهلاك منذ شرائها لتتأكد أن ذلك مقصود. لا يسجّل أي قيد.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.fixed_assets_watch@1"],
  params: {
    grace_days: { type: "integer", min: 30, max: 365, default: 60, label: { en: "Give new assets (days)", ar: "مهلة الأصول الجديدة (أيام)" }, help: { en: "Assets bought more recently than this are not flagged.", ar: "لا تُنبَّه الأصول المشتراة بعد هذه المدة." } },
  },
  capabilities: ["finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const rep = await erpReport(ctx, "fixed_assets", { period: "today" })
    if (!rep) return { breaches: [], decision: { ledger_available: false } }
    const rows: any[] = rep.data.rows ?? []
    const flagged = rows.filter((r) => num(r.cost) > 0 && num(r.accumulated_depreciation) === 0 && r.purchase_date && daysBetween(String(r.purchase_date), today) >= Number(ctx.params.grace_days) && !/scrap|sold|draft|cancel/i.test(String(r.status ?? "")))
    const decision = { ledger_available: true, assets: rows.length, without_depreciation: flagged.length }
    if (!flagged.length) return { breaches: [], decision }
    const cur = rep.currency, cost = flagged.reduce((s, r) => s + num(r.cost), 0)
    const advice = zadvice({
      what: { en: `${flagged.length} assets (cost ${money(cost, cur)}) show no depreciation since they were bought.`, ar: `${flagged.length} أصول (تكلفتها ${money(cost, cur)}) لا يظهر لها إهلاك منذ شرائها.` },
      why: { en: "If your policy is to depreciate these assets, profit is overstated until depreciation is recorded. If not, nothing needs to change.", ar: "إذا كانت سياستك إهلاك هذه الأصول فإن الربح مبالغ فيه حتى يُسجَّل الإهلاك، وإلا فلا يلزم تغيير." },
      recommend: { en: "Ask your accountant whether these assets should be depreciated and from which date.", ar: "اسأل محاسبك هل يجب إهلاك هذه الأصول ومن أي تاريخ." },
      action: { en: "Open the fixed assets report.", ar: "افتح تقرير الأصول الثابتة." }, target: { screen: "finance.reports" },
      supporting: [acct("Assets without depreciation", "أصول بلا إهلاك", String(flagged.length)), acct("Their cost", "تكلفتها", money(cost, cur)), acct("Oldest purchase", "أقدم شراء", String(flagged.map((r) => String(r.purchase_date)).sort()[0]).slice(0, 10))],
      prepared: [ztask(ctx, { id: "review_depreciation", label: { en: "Add a task to confirm depreciation", ar: "أضف مهمة لتأكيد الإهلاك" }, title: "Confirm depreciation of fixed assets", detail: `${flagged.length} assets show no depreciation. Confirm the policy with your accountant.`, dueInDays: 14 })],
    })
    return { breaches: [zbreach(`fixed_assets:${monthOf(ctx.now)}`, "assets", monthOf(ctx.now), "info", "Assets", advice)], decision }
  },
  notice: znotice({ en: "Check depreciation of your assets", ar: "راجع إهلاك أصولك" }, (n) => ({ en: `${n} asset notes`, ar: `${n} ملاحظات أصول` }), "info"),
})
