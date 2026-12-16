import { defineSkill } from "../engine"
import { fact } from "../advice"
import { acct, erpReport, money, monthOf, num, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import type { Breach } from "../types"

/** The Sedra customer id of an accounting party id: the company party "<id>:biz" belongs to the same customer as the personal party "<id>". */
export const coreCustomerId = (id: unknown) => String(id ?? "").replace(/:biz$/, "")

/**
 * One row per Sedra customer. When business parties are on, the ledger can return the personal party and the company ("<id>:biz")
 * party of the same customer, in either order. Their amounts are added (the customer owes both), the display name is the party
 * owing more (ties by party id), and the result never depends on the order of the rows. Rows without a party id are kept as they are.
 */
export function mergeParties(rows: any[]): any[] {
  const out: any[] = [], by = new Map<string, any[]>()
  for (const r of rows) {
    if (!r.customer_id) { out.push(r); continue }
    const k = coreCustomerId(r.customer_id)
    by.set(k, [...(by.get(k) ?? []), r])
  }
  for (const [k, g] of by) {
    if (g.length === 1) { out.push({ ...g[0], customer_id: k, party_ids: [String(g[0].customer_id)] }); continue }
    const sorted = [...g].sort((a, b) => num(b.total) - num(a.total) || String(a.customer_id).localeCompare(String(b.customer_id)))
    const sum = (f: string) => g.reduce((t, r) => t + (Number.isFinite(num(r[f])) ? num(r[f]) : 0), 0)
    const ledger = g.some((r) => Number.isFinite(num(r.ledger_balance))) ? g.reduce((t, r) => t + (Number.isFinite(num(r.ledger_balance)) ? num(r.ledger_balance) : num(r.total)), 0) : undefined
    out.push({ ...sorted[0], customer_id: k, party_ids: g.map((r) => String(r.customer_id)).sort(), total: sum("total"), not_due: sum("not_due"), d90_plus: sum("d90_plus"), ...(ledger === undefined ? {} : { ledger_balance: ledger }) })
  }
  return out
}

/** Payment behaviour per Sedra customer: the worse (later) of the personal and company party, whatever order they arrive in. */
export function mergeBehaviour(rows: any[]): Map<string, any> {
  const m = new Map<string, any>()
  for (const x of rows) {
    if (!x.customer_id) continue
    const k = coreCustomerId(x.customer_id), cur = m.get(k)
    const n = (v: any) => (Number.isFinite(num(v)) ? num(v) : 0)
    if (!cur || n(x.avg_days_late) > n(cur.avg_days_late) || (n(x.avg_days_late) === n(cur.avg_days_late) && (n(x.late_payments) > n(cur.late_payments) || (n(x.late_payments) === n(cur.late_payments) && String(x.customer_id) < String(cur.customer_id))))) m.set(k, x)
  }
  return m
}

/**
 * Zain: customer credit risk and concentration, from the ledger: who owes a lot, how old it is, how they have paid before, and
 * whether one customer is too large a share of what is owed. The risk tier and its reasons are deterministic and stated. Zain
 * recommends and prepares a review task (credit terms, limit, holding new credit); it prepares NO message to a customer: reminders and
 * outreach belong to Sara (sales.receivables_followup). Business customers carry their classification and agreed payment terms
 * (Retail, Business or Both, read through customers.search). Credit limits are not stored anywhere, so none is invented: the
 * recommendation is to set one.
 */
export default defineSkill({
  key: "finance.customer_credit_risk",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "Customer credit risk", ar: "مخاطر ائتمان العملاء" },
  description: {
    en: "Rates customers who owe you money by how old the debt is and how they paid before, and warns when one customer is too large a share of what you are owed. It recommends credit terms; it never contacts a customer.",
    ar: "يقيّم العملاء المدينين لك بحسب قِدم الدين وسلوك الدفع السابق، وينبّه عندما يشكّل عميل واحد حصة كبيرة مما يُستحق لك. يوصي بشروط الائتمان ولا يتواصل مع أي عميل.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["finance.customer_credit_risk@1"],
  params: {
    concentration_pct: { type: "integer", min: 10, max: 90, default: 30, label: { en: "One customer's share to flag (%)", ar: "حصة العميل الواحد للتنبيه (%)" }, help: { en: "Flag when one customer owes more than this share of all customer balances.", ar: "تنبيه عندما يدين عميل واحد بأكثر من هذه النسبة من أرصدة العملاء." } },
    min_balance: { type: "integer", min: 1, max: 1000000, default: 200, label: { en: "Smallest balance to rate", ar: "أصغر رصيد للتقييم" }, help: { en: "Customers owing less than this (business currency) are not rated.", ar: "لا يُقيَّم العملاء المدينون بأقل من هذا المبلغ (بعملة النشاط)." } },
  },
  capabilities: ["finance.erp_report", "customers.search", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const ag = await erpReport(ctx, "receivables_ageing", { period: "today" })
    if (!ag) return { breaches: [], decision: { ledger_available: false } }
    const cur = ag.currency
    const custs = mergeParties(ag.data.customers ?? []).map((c: any) => ({ ...c, total: num(c.total), overdue: num(c.total) - num(c.not_due), exposure: Number.isFinite(num(c.ledger_balance)) ? num(c.ledger_balance) : num(c.total) })).filter((c: any) => c.total > 0)
    const grand = custs.reduce((s: number, c: any) => s + c.total, 0)
    const bh = await erpReport(ctx, "customer_payment_behaviour", { from: new Date(ctx.now.getTime() - 364 * 864e5).toISOString().slice(0, 10), to: today })
    const behaviour = mergeBehaviour(bh?.data.customers ?? [])
    // Classification (Retail, Business, Both) per customer; read failures degrade to "not classified", never to a guess.
    const kinds = new Map<string, any>()
    const ks: any = await ctx.tryCall("customers.search", { kind: "business", limit: 100 })
    if (ks.ok) for (const k of ks.data?.customers ?? []) kinds.set(String(k.id), k)
    const coreId = coreCustomerId
    const breaches: Breach[] = []
    const tiers = custs.filter((c: any) => c.total >= Number(ctx.params.min_balance)).map((c: any) => {
      const b = c.customer_id ? behaviour.get(String(c.customer_id)) : undefined
      const reasons: { en: string; ar: string }[] = []
      const over90 = num(c.d90_plus) > 0, share = c.total > 0 ? c.overdue / c.total : 0
      const lateAvg = b && num(b.late_payments) >= 2 ? num(b.avg_days_late) : NaN
      if (over90) reasons.push({ en: "has a balance more than 90 days overdue", ar: "لديه رصيد متأخر أكثر من 90 يومًا" })
      if (share >= 0.5 && c.overdue > 0) reasons.push({ en: `${Math.round(share * 100)}% of the balance is overdue`, ar: `${Math.round(share * 100)}% من الرصيد متأخر` })
      if (Number.isFinite(lateAvg) && lateAvg >= 30) reasons.push({ en: `usually pays about ${Math.round(lateAvg)} days late`, ar: `يتأخر عادة نحو ${Math.round(lateAvg)} يومًا` })
      const tier = over90 || reasons.length >= 2 ? "high" : reasons.length === 1 || c.overdue > 0 ? "watch" : "normal"
      return { c, tier, reasons }
    })
    for (const { c, tier, reasons } of tiers.filter((t: any) => t.tier === "high").sort((a: any, b: any) => b.c.exposure - a.c.exposure).slice(0, 5)) {
      const id = coreId(c.customer_id ?? c.customer), k = kinds.get(id)
      const terms = k?.business?.payment_terms_days
      const advice = zadvice({
        what: { en: `${c.customer} is a high credit risk: ${reasons.map((r) => r.en).join(", ")}. Owed ${money(c.total, cur)}.`, ar: `${c.customer} عميل عالي المخاطر: ${reasons.map((r) => r.ar).join("، ")}. المستحق ${money(c.total, cur)}.` },
        why: { en: "Rated high when a balance is over 90 days overdue or two warning signs show. More credit to such a customer adds to the loss you may have to write off.", ar: "يُصنَّف عالي المخاطر عند وجود رصيد متأخر أكثر من 90 يومًا أو ظهور علامتين تحذيريتين. زيادة الائتمان لهذا العميل تزيد الخسارة التي قد تضطر لشطبها." },
        recommend: { en: "Hold new credit until the overdue part is paid, set a credit limit and shorter terms, and ask for payment on delivery meanwhile. Sara can prepare the reminder.", ar: "أوقف الائتمان الجديد حتى سداد المتأخر، وحدّد سقف ائتمان وشروطًا أقصر، واطلب الدفع عند التسليم في الأثناء. يمكن لسارة تجهيز التذكير." },
        action: { en: "Open the customer.", ar: "افتح العميل." }, target: { screen: "customers.detail", id },
        supporting: [acct("Owed", "المستحق", money(c.total, cur)), acct("Overdue", "المتأخر", money(c.overdue, cur)), ...(num(c.d90_plus) > 0 ? [acct("Over 90 days", "أكثر من 90 يومًا", money(num(c.d90_plus), cur))] : []), fact("Customer type", "نوع العميل", k ? String(k.kind) : "Not classified"), ...(terms ? [fact("Agreed terms (days)", "الشروط المتفق عليها (أيام)", String(terms))] : [])],
        prepared: [ztask(ctx, { id: "review_credit_terms", label: { en: "Add a task to review credit terms", ar: "أضف مهمة لمراجعة شروط الائتمان" }, title: `Review credit for ${c.customer}`, detail: `${reasons.map((r) => r.en).join("; ")}. Owed ${money(c.total, cur)}. Decide a credit limit and terms.`, priority: "high", dueInDays: 2, target: { screen: "customers.detail", id } })],
      })
      breaches.push(zbreach(`credit_risk:${id}`, "customer", id, "warning", String(c.customer), advice, { risk_tier: "high", reasons: reasons.map((r) => r.en), customer_kind: k?.kind ?? null }))
    }
    const top = [...custs].sort((a: any, b: any) => b.total - a.total)[0]
    if (top && grand > 0 && (top.total / grand) * 100 >= Number(ctx.params.concentration_pct) && custs.length > 1) {
      const share = Math.round((top.total / grand) * 100)
      const advice = zadvice({
        what: { en: `${top.customer} owes ${share}% of everything customers owe you (${money(top.total, cur)} of ${money(grand, cur)}).`, ar: `${top.customer} يدين بنسبة ${share}% من كل ما يستحق لك على العملاء (${money(top.total, cur)} من ${money(grand, cur)}).` },
        why: { en: "If one customer pays late or not at all, a large part of your cash is affected.", ar: "إذا تأخر عميل واحد أو لم يدفع تتأثر نسبة كبيرة من نقدك." },
        recommend: { en: "Agree a payment plan with this customer and avoid adding to the balance until it falls.", ar: "اتفق مع هذا العميل على خطة سداد وتجنّب زيادة الرصيد حتى ينخفض." },
        action: { en: "Open the receivables report.", ar: "افتح تقرير المدينين." }, target: { screen: "finance.reports" },
        supporting: [acct("Largest customer balance", "أكبر رصيد عميل", money(top.total, cur)), acct("All customer balances", "كل أرصدة العملاء", money(grand, cur)), fact("Share", "الحصة", `${share}%`)],
        prepared: [ztask(ctx, { id: "review_concentration", label: { en: "Add a task to agree a payment plan", ar: "أضف مهمة للاتفاق على خطة سداد" }, title: `Reduce exposure to ${top.customer}`, detail: `${share}% of receivables.`, priority: "normal", dueInDays: 5 })],
      })
      breaches.push(zbreach(`credit_concentration:${monthOf(ctx.now)}`, "receivables", monthOf(ctx.now), "info", "Concentration", advice))
    }
    return { breaches, decision: { ledger_available: true, rated: tiers.length, high: tiers.filter((t: any) => t.tier === "high").length, watch: tiers.filter((t: any) => t.tier === "watch").length, classification_available: ks.ok } }
  },
  notice: znotice({ en: "A customer is a credit risk", ar: "عميل يشكّل خطرًا ائتمانيًا" }, (n) => ({ en: `${n} customer credit warnings`, ar: `${n} تنبيهات ائتمان عملاء` })),
})
