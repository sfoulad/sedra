import { r3 } from "./finance-kit"
import type { L10n } from "./types"

/**
 * Financial ratios and health indicators (Zain). Every ratio states its formula and the components it used, so a figure can be
 * checked by hand. Components come from the ledger; a ratio is `null` (unknown) when a component is missing, never zero. The
 * current ratio uses only the named components (cash, receivables, inventory against supplier payables): it is labelled that
 * way and is not the accounting-standard current ratio, which needs the full classification of the balance sheet.
 * Thresholds are disclosed with each result and are guidance, not accounting advice.
 */
export type RatioInput = {
  days: number
  revenue: number | null
  cost_of_sales: number | null
  operating_expenses: number | null
  net_income: number | null
  cash: number | null
  receivables: number | null
  inventory: number | null
  payables: number | null
  total_liabilities: number | null
  equity: number | null
}
export type Ratio = {
  key: "gross_margin" | "net_margin" | "current_ratio" | "quick_ratio" | "dso" | "dpo" | "debt_to_equity" | "cash_cover_days"
  value: number | null
  unit: "percent" | "ratio" | "days"
  status: "healthy" | "watch" | "risk" | "unknown"
  label: L10n
  formula: L10n
  components: Record<string, number>
  threshold: L10n
}
const ok = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n)
const div = (a: number | null, b: number | null) => (ok(a) && ok(b) && b !== 0 ? a / b : null)
const rate = (v: number | null, watch: (v: number) => boolean, risk: (v: number) => boolean): Ratio["status"] => (v === null ? "unknown" : risk(v) ? "risk" : watch(v) ? "watch" : "healthy")
const comps = (o: Record<string, number | null>) => Object.fromEntries(Object.entries(o).filter(([, v]) => ok(v)).map(([k, v]) => [k, r3(v as number)])) as Record<string, number>

export function computeRatios(i: RatioInput): Ratio[] {
  const days = i.days > 0 ? i.days : 90
  const gm = ok(i.revenue) && ok(i.cost_of_sales) && i.revenue > 0 ? ((i.revenue - i.cost_of_sales) / i.revenue) * 100 : null
  const nm = ok(i.revenue) && ok(i.net_income) && i.revenue > 0 ? (i.net_income / i.revenue) * 100 : null
  const curA = ok(i.cash) && ok(i.receivables) && ok(i.inventory) ? i.cash + i.receivables + i.inventory : null
  const cr = div(curA, i.payables)
  const quickA = ok(i.cash) && ok(i.receivables) ? i.cash + i.receivables : null
  const qr = div(quickA, i.payables)
  const dso = ok(i.receivables) && ok(i.revenue) && i.revenue > 0 ? (i.receivables / i.revenue) * days : null
  const dpo = ok(i.payables) && ok(i.cost_of_sales) && i.cost_of_sales > 0 ? (i.payables / i.cost_of_sales) * days : null
  const de = ok(i.total_liabilities) && ok(i.equity) && i.equity > 0 ? i.total_liabilities / i.equity : null
  const outflow = ok(i.cost_of_sales) && ok(i.operating_expenses) ? i.cost_of_sales + i.operating_expenses : null
  const cover = ok(i.cash) && outflow !== null && outflow > 0 ? i.cash / (outflow / days) : null
  const R = (n: number | null) => (n === null ? null : r3(n))
  return [
    { key: "gross_margin", value: R(gm), unit: "percent", status: rate(gm, (v) => v < 25, (v) => v < 10), label: { en: "Gross margin", ar: "هامش الربح الإجمالي" }, formula: { en: "(Sales - cost of sales) / sales", ar: "(المبيعات - تكلفة المبيعات) / المبيعات" }, components: comps({ sales: i.revenue, cost_of_sales: i.cost_of_sales }), threshold: { en: "Watch below 25%, risk below 10%.", ar: "تنبيه تحت 25% وخطر تحت 10%." } },
    { key: "net_margin", value: R(nm), unit: "percent", status: rate(nm, (v) => v < 5, (v) => v < 0), label: { en: "Net margin", ar: "هامش صافي الربح" }, formula: { en: "Net profit / sales", ar: "صافي الربح / المبيعات" }, components: comps({ sales: i.revenue, net_profit: i.net_income }), threshold: { en: "Watch below 5%, risk below 0%.", ar: "تنبيه تحت 5% وخطر تحت 0%." } },
    { key: "current_ratio", value: R(cr), unit: "ratio", status: rate(cr, (v) => v < 1.5, (v) => v < 1), label: { en: "Short-term cover (named items)", ar: "تغطية الالتزامات القصيرة (بنود محددة)" }, formula: { en: "(Cash + customer balances + inventory) / supplier payables", ar: "(النقد + أرصدة العملاء + المخزون) / مستحقات الموردين" }, components: comps({ cash: i.cash, receivables: i.receivables, inventory: i.inventory, payables: i.payables }), threshold: { en: "Watch below 1.5, risk below 1. Uses only the items named; other short-term items are not included.", ar: "تنبيه تحت 1.5 وخطر تحت 1. يستخدم البنود المذكورة فقط." } },
    { key: "quick_ratio", value: R(qr), unit: "ratio", status: rate(qr, (v) => v < 1, (v) => v < 0.5), label: { en: "Quick cover (without inventory)", ar: "التغطية السريعة (بدون المخزون)" }, formula: { en: "(Cash + customer balances) / supplier payables", ar: "(النقد + أرصدة العملاء) / مستحقات الموردين" }, components: comps({ cash: i.cash, receivables: i.receivables, payables: i.payables }), threshold: { en: "Watch below 1, risk below 0.5.", ar: "تنبيه تحت 1 وخطر تحت 0.5." } },
    { key: "dso", value: R(dso), unit: "days", status: rate(dso, (v) => v > 45, (v) => v > 75), label: { en: "Days to collect from customers", ar: "أيام التحصيل من العملاء" }, formula: { en: `Customer balances / sales x ${days} days`, ar: `أرصدة العملاء / المبيعات × ${days} يومًا` }, components: comps({ receivables: i.receivables, sales: i.revenue }), threshold: { en: "Watch above 45 days, risk above 75.", ar: "تنبيه فوق 45 يومًا وخطر فوق 75." } },
    { key: "dpo", value: R(dpo), unit: "days", status: dpo === null ? "unknown" : "healthy", label: { en: "Days to pay suppliers", ar: "أيام السداد للموردين" }, formula: { en: `Supplier payables / cost of sales x ${days} days`, ar: `مستحقات الموردين / تكلفة المبيعات × ${days} يومًا` }, components: comps({ payables: i.payables, cost_of_sales: i.cost_of_sales }), threshold: { en: "Shown for information; compare with your supplier terms.", ar: "للمعلومة؛ قارنها بشروط مورديك." } },
    { key: "debt_to_equity", value: R(de), unit: "ratio", status: rate(de, (v) => v > 2, (v) => v > 4), label: { en: "Liabilities against owner equity", ar: "الالتزامات مقابل حقوق الملكية" }, formula: { en: "Total liabilities / equity (only when equity is positive)", ar: "إجمالي الالتزامات / حقوق الملكية (عند كون الحقوق موجبة فقط)" }, components: comps({ liabilities: i.total_liabilities, equity: i.equity }), threshold: { en: "Watch above 2, risk above 4.", ar: "تنبيه فوق 2 وخطر فوق 4." } },
    { key: "cash_cover_days", value: R(cover), unit: "days", status: rate(cover, (v) => v < 60, (v) => v < 30), label: { en: "Days of cash cover", ar: "أيام تغطية النقد" }, formula: { en: `Cash / (average daily cost of sales + operating expenses over ${days} days)`, ar: `النقد / (متوسط التكلفة اليومية للمبيعات والمصروفات التشغيلية خلال ${days} يومًا)` }, components: comps({ cash: i.cash, cost_of_sales: i.cost_of_sales, operating_expenses: i.operating_expenses }), threshold: { en: "Watch below 60 days, risk below 30.", ar: "تنبيه تحت 60 يومًا وخطر تحت 30." } },
  ]
}
