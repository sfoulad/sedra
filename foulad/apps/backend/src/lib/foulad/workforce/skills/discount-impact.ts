import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, fact, type Advice, type PreparedAction } from "../advice"
import { dayMs, followupTask, monthKey } from "../sales-kit"
import { fill } from "../text"
import { InvalidMoneyError, exact, fixedMoney, reportIncomplete, sameCurrency } from "../../currency-totals"
import { currencyDecimals } from "../../money-precision"

/**
 * Sara (sales): how much of the last 30 days of sales went out as discounts, and which code carries most of it.
 * Commerce figures only (labelled as estimates); product margin needs ERP cost data and is reported as blocked, not guessed.
 */
export default defineSkill({
  key: "sales.discount_impact",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Discount impact", ar: "أثر الخصومات" },
  description: {
    en: "Tells you once a month when discounts take a large share of sales, and which discount code carries most of it. Uses order figures, not product margins.",
    ar: "يبلّغك مرة في الشهر عندما تستحوذ الخصومات على حصة كبيرة من المبيعات وأي رمز خصم يحمل أغلبها. يستخدم أرقام الطلبات لا هوامش المنتجات.",
  },
  triggers_text: { en: "Every 24 hours.", ar: "كل 24 ساعة." },
  covers: ["sales.discount_impact@1"],
  params: { low_margin_pct: { type: "percentage", min: 1, max: 90, default: 20, label: { en: "Low margin below", ar: "هامش منخفض دون" }, help: { en: "Products sold with a gross margin below this, in your books.", ar: "منتجات بيعت بهامش ربح إجمالي دونه في دفاترك." } }, discount_share_pct: { type: "percentage", min: 1, max: 80, default: 15, label: { en: "Discount share worth a look", ar: "حصة الخصم التي تستحق النظر" }, help: { en: "Discounts as a share of sales before discount.", ar: "الخصومات كنسبة من المبيعات قبل الخصم." } } },
  capabilities: ["promotions.performance", "reports.sales_summary", "finance.erp_report", "catalog.products.search", "memory.assignments.save", "memory.recommendations.propose"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const from = new Date(ctx.now.getTime() - 30 * dayMs).toISOString(), to = ctx.now.toISOString()
    const [p, s]: any[] = await Promise.all([ctx.tryCall("promotions.performance", { from, to }), ctx.call("reports.sales_summary", { from, to })])
    if (!p.ok) return { breaches: [], decision: { judged: false, reason: "promotions_unavailable" } }
    if (reportIncomplete(p.data)) return { breaches: [], decision: { judged: false, reason: "incomplete_report" } }
    const rows = (p.data?.promotions ?? p.data?.codes ?? p.data ?? []) as any[]
    const codes = rows.map((c) => ({ code: c.code ?? c.id, amount: Number(c.discount_total ?? 0) })).filter((c) => c.amount > 0)
    const discount = codes.reduce((a, c) => a + c.amount, 0)
    // Discounts in several currencies, or in another currency than the sales, are never added or compared.
    const currencies = new Set([...rows.map((c) => c.currency_code), s?.currency_code].filter(Boolean).map((c) => String(c).toLowerCase()))
    if (reportIncomplete(s)) return { breaches: [], decision: { judged: false, reason: "incomplete_report" } }
    if (s?.mixed_currency === true || currencies.size > 1) return { breaches: [], decision: { judged: false, reason: "mixed_currency" } }
    const revenue = Number(s.revenue ?? s.total_revenue ?? 0)
    const breaches: any[] = []
    const dec: Record<string, unknown> = { judged: true }
    // Accounting view: margin per product and the discount ERP recorded (only where a list price was sent).
    const pp: any = await ctx.tryCall("finance.erp_report", { report: "product_profitability", from: new Date(ctx.now.getTime() - 29 * dayMs).toISOString().slice(0, 10), to: ctx.now.toISOString().slice(0, 10) })
    const acct = pp.ok && pp.data?.available === true ? pp.data.data : null
    dec.accounting = !!acct
    const recorded = acct ? Number(acct.total_discount_given) : NaN
    if (acct) {
      const low = (acct.rows ?? []).filter((r: any) => r.margin_percent !== null && r.margin_percent !== undefined && Number(r.margin_percent) < Number(ctx.params.low_margin_pct) && Number(r.revenue) > 0).sort((a: any, b: any) => Number(a.margin_percent) - Number(b.margin_percent)).slice(0, 3)
      if (low.length) {
        // A proposed correction: the catalog price that would bring each product to the target margin, from its real unit cost and
        // what it actually nets per unit in the books. A rise is capped at 40% per review. Prices change only if the merchant approves.
        const cur0 = String(ctx.tenant.currency ?? "").toLowerCase()
        const changes: { variant_id: string; amount: string }[] = []
        const lines: string[] = []
        for (const r of low) {
          const qty = Number(r.qty), rev = Number(r.revenue), cogs = Number(r.cogs)
          if (!(qty > 0) || !(rev > 0) || !(cogs >= 0)) continue
          const found: any = await ctx.tryCall("catalog.products.search", { q: String(r.sku), limit: 5 })
          const variant = found.ok ? (found.data?.products ?? []).flatMap((pr: any) => pr.variants ?? []).find((v: any) => String(v.sku) === String(r.sku)) : null
          const price = variant?.prices?.find((x: any) => sameCurrency(x.currency_code, cur0))
          if (!variant || !price || !(Number(price.amount) > 0)) continue
          const net = rev / qty, unit = cogs / qty, target = Number(ctx.params.low_margin_pct) / 100
          const ratio = Math.min(1.4, Math.max(1, unit / (1 - target) / net))
          if (ratio <= 1.0005) continue
          // Exact decimal, in the currency's OWN minor units (BHD 3, USD/SAR 2, JPY 0): the proposal is rounded UP to the next
          // minor unit (the margin ratio is first rounded to 8 places, so binary float noise cannot add a minor unit) and is a valid catalog price (a price with more decimals would be refused on approval).
          let proposed: string
          try { proposed = exact(price.amount).times(exact(ratio).decimalPlaces(8, 4)).decimalPlaces(currencyDecimals(cur0), 0).toFixed(currencyDecimals(cur0)) } catch (e) { if (e instanceof InvalidMoneyError) continue; throw e }
          const after = ((net * (Number(proposed) / Number(price.amount)) - unit) / (net * (Number(proposed) / Number(price.amount)))) * 100
          changes.push({ variant_id: String(variant.id), amount: proposed })
          lines.push(`${r.sku}: ${fixedMoney(price.amount, cur0)} to ${proposed} (margin ${Number(r.margin_percent).toFixed(1)}% to about ${after.toFixed(1)}%)`)
        }
        const priceFix: PreparedAction[] = changes.length ? [{
          id: "propose_price_correction", capability: "catalog.prices.bulk_update", requires_approval: true, target: { screen: "products.list" },
          label: { en: "Propose a pricing correction for review", ar: "اقترح تصحيح تسعير للمراجعة" },
          preview: { en: `Proposes these price changes for your approval (nothing changes until you approve): ${lines.join("; ")}.`, ar: `يقترح تغييرات الأسعار هذه لموافقتك (لا يتغير شيء قبل موافقتك): ${lines.join("؛ ")}.` },
          input: { changes },
        }] : []
        const names = low.map((r: any) => `${r.sku} (${Number(r.margin_percent).toFixed(1)}%)`).join(", ")
        const advice: Advice = {
          what: fill({ en: "Low margin in your books over the last 30 days: {n}.", ar: "هامش منخفض في دفاترك خلال آخر 30 يومًا: {n}." }, { n: names }),
          why: { en: "These products earn little after their cost, so any discount on them can turn a sale into a loss.", ar: "تربح هذه المنتجات قليلًا بعد تكلفتها لذا قد يحوّل أي خصم عليها البيع إلى خسارة." },
          recommend: { en: "Review their prices and keep discounts off them until the margin is healthy.", ar: "راجع أسعارها وأبعد الخصومات عنها إلى أن يصبح الهامش جيدًا." },
          specialist: "sales", action: { en: "Open the product report.", ar: "افتح تقرير المنتجات." }, target: { screen: "finance.reports", id: "product_profitability" },
          supporting: low.flatMap((r: any) => [fact(`${r.sku} margin`, `هامش ${r.sku}`, `${Number(r.margin_percent).toFixed(1)}%`, "accounting")]).concat([fact("Gross profit, all products", "إجمالي الربح، كل المنتجات", String(acct.total_gross_profit), "accounting")]),
          prepared: [...priceFix, followupTask({ id: "review_low_margin", now: ctx.now, label: { en: priceFix.length ? "Add a task to review the rest" : "A task to review prices of low-margin products", ar: priceFix.length ? "أضف مهمة لمراجعة الباقي" : "مهمة لمراجعة أسعار المنتجات منخفضة الهامش" }, title: "Review low-margin product prices", detail: `Low margin over the last 30 days (accounting): ${names}. Review prices and avoid discounts on them.`, priority: "normal", dueInDays: 5, target: { screen: "finance.reports", id: "product_profitability" } })].slice(0, 2),
        }
        breaches.push({ subject_key: `low_margin:${monthKey(ctx.now)}`, subject_type: "business", subject_id: ctx.tenantId, severity: "info", data: { label: "Low margin products", advice, kind: "low_margin" } })
      }
    }
    if (revenue > 0 && discount > 0) {
      const share = Math.round((discount / (revenue + discount)) * 100)
      dec.share_pct = share
      if (share >= Number(ctx.params.discount_share_pct)) {
        const top = codes.sort((a, b) => b.amount - a.amount)[0]
        const cc = String(s.currency_code ?? ctx.tenant.currency ?? "").toUpperCase()
        const booked = acct ? fact("Discount recorded in your books", "الخصم المسجل في دفاترك", recorded > 0 ? recorded.toFixed(3) : "Not recorded", "accounting") : fact("Discount in your books", "الخصم في دفاترك", "Needs accounting")
        const advice: Advice = {
          what: fill({ en: "Discounts took {p}% of sales in the last 30 days ({a} {c}).", ar: "استحوذت الخصومات على {p}% من المبيعات خلال آخر 30 يومًا ({a} {c})." }, { p: share, a: Math.round(discount), c: cc }),
          why: { en: `The code ${top.code} accounts for most of it. Deep or constant discounts train customers to wait for them.`, ar: `الرمز ${top.code} يحمل أغلبها. الخصومات العميقة أو الدائمة تعوّد العملاء على انتظارها.` },
          recommend: { en: "Check whether that code brings new customers or only discounts sales you would have made anyway.", ar: "تحقق هل يجلب هذا الرمز عملاء جددًا أم يخفّض مبيعات كانت ستتم على أي حال." },
          specialist: "sales", action: { en: "Open promotions.", ar: "افتح العروض." }, target: { screen: "promotions.list" },
          supporting: [fact("Discount share", "حصة الخصم", `${share}%`, "commerce_estimate"), fact("Largest code", "أكبر رمز", String(top.code), "commerce_estimate"), booked],
        }
        breaches.push({ subject_key: `discount_impact:${monthKey(ctx.now)}`, subject_type: "business", subject_id: ctx.tenantId, severity: "info", data: { label: "Discount impact", advice, share, kind: "discount" } })
      }
    }
    return { breaches, decision: dec }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "Discounts or margins need a look", ar: "الخصومات أو الهوامش تحتاج نظرة" }, many: (n) => ({ en: `${n} discount and margin points need a look`, ar: `${n} نقاط عن الخصومات والهوامش تحتاج نظرة` }) }, eps)
  },
  recommend: (_ctx, e) => (e.data?.advice ? adviceRecommendation("marketing", e.data.advice, [e.data.kind === "low_margin" ? { source: "finance.erp_report", summary: "Products with a low gross margin in the books over 30 days" } : { source: "promotions.performance", summary: `Discounts ${e.data.share}% of sales in 30 days` }]) : null),
})
