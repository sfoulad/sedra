import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, fact, type Advice, type PreparedAction } from "../advice"
import { customerMessage, dayMs, draftOf, followupTask, monthKey, pagedOrders } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): customer retention and basket ideas from the business's own orders. Two deterministic findings:
 * (1) good customers (several orders) who have been inactive longer than the window, a win-back task with a draft;
 * (2) the product pair most often bought together in the last 90 days, a cross-sell / repeat-purchase suggestion.
 * Never contacts customers; the draft is for the merchant. Customer details are not read: ids only.
 */
export default defineSkill({
  key: "sales.customer_opportunities",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Customer opportunities", ar: "فرص العملاء" },
  description: {
    en: "Finds good customers who have gone quiet and the products customers most often buy together, and prepares a follow-up task with a message draft. It never contacts anyone.",
    ar: "يجد العملاء الجيدين الذين انقطعوا والمنتجات التي يشتريها العملاء معًا غالبًا، ويجهّز مهمة متابعة مع مسودة رسالة. لا يتواصل مع أحد.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة في اليوم." },
  covers: ["sales.customer_opportunities@1"],
  params: {
    inactive_days: { type: "integer", min: 14, max: 365, default: 60, label: { en: "Quiet for (days)", ar: "منقطع منذ (أيام)" }, help: { en: "A customer with repeat orders and no activity for this long is flagged.", ar: "يُنبَّه إلى عميل لديه طلبات متكررة وبلا نشاط منذ هذه المدة." } },
    min_orders: { type: "integer", min: 2, max: 20, default: 2, label: { en: "Orders to count as a good customer", ar: "طلبات لاعتباره عميلًا جيدًا" }, help: { en: "Customers with at least this many orders.", ar: "العملاء الذين لديهم هذا العدد من الطلبات على الأقل." } },
  },
  capabilities: ["customers.search", "orders.list", "finance.erp_report", "memory.assignments.save", "memory.recommendations.propose"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const breaches: Breach[] = []
    // A year of orders: the last one of a quiet customer carries the message, the last 90 days drive the product suggestions.
    const yearOrders = await pagedOrders(ctx, { since: new Date(ctx.now.getTime() - 365 * dayMs).toISOString() }, { pages: 5 })
    const recent = ctx.now.getTime() - 90 * dayMs
    const orders = yearOrders.filter((o) => new Date(o.created_at).getTime() >= recent)
    const nameOf = (i: any): string => String(i.title ?? "")
    const c: any = await ctx.tryCall("customers.search", { limit: 100, kind: "retail" })
    let quiet = 0
    if (c.ok) {
      const rows = (c.data?.customers ?? c.data ?? []) as any[]
      const cutoff = ctx.now.getTime() - Number(ctx.params.inactive_days) * dayMs
      const list = rows.filter((x) => Number(x.orders_count) >= Number(ctx.params.min_orders) && x.last_activity_at && new Date(x.last_activity_at).getTime() < cutoff)
      quiet = list.length
      if (list.length) {
        const spent = (x: any) => Number((x.total_spent ?? [])[0]?.amount ?? 0)
        // Authoritative gross profit per customer, where the books have it; otherwise rank by what they spent (commerce).
        const cp: any = await ctx.tryCall("finance.erp_report", { report: "customer_profitability", period: "this_year" })
        const profit = new Map<string, number>()
        if (cp.ok && cp.data?.available === true) for (const r of cp.data?.data?.rows ?? []) if (r.customer_id) profit.set(String(r.customer_id), Number(r.gross_profit))
        const key = (x: any) => (profit.has(String(x.id)) ? profit.get(String(x.id)) as number : -Infinity)
        const ranked = profit.size ? list.sort((a, b) => key(b) - key(a) || spent(b) - spent(a)) : list.sort((a, b) => spent(b) - spent(a))
        const top = ranked.slice(0, 5)
        const topProfit = top.filter((x) => profit.has(String(x.id))).reduce((a, x) => a + (profit.get(String(x.id)) as number), 0)
        // The most valuable quiet customer who has an order to attach the message to: products they have not bought, from what
        // others bought with theirs, then the shop's best sellers.
        const winBack: PreparedAction[] = []
        const bought = (cid: string) => new Set<string>(yearOrders.filter((o) => String(o.customer_id) === cid).flatMap((o) => (o.items ?? []).map(nameOf).filter(Boolean)))
        const counts = new Map<string, number>()
        for (const o of orders) if (o.status !== "canceled") for (const t of new Set<string>((o.items ?? []).map(nameOf).filter(Boolean))) counts.set(t, (counts.get(t) ?? 0) + 1)
        for (const x of top) {
          const last = yearOrders.find((o) => String(o.customer_id) === String(x.id) && o.status !== "canceled")
          if (!last) continue
          const own = bought(String(x.id))
          const together = new Map<string, number>()
          for (const o of orders) { const t = (o.items ?? []).map(nameOf); if (t.some((n: string) => own.has(n))) for (const n of t) if (n && !own.has(n)) together.set(n, (together.get(n) ?? 0) + 1) }
          const pick = (m: Map<string, number>) => [...m.entries()].filter(([n]) => !own.has(n)).sort((a, b) => b[1] - a[1]).map(([n]) => n)
          const suggest = [...new Set([...pick(together), ...pick(counts)])].slice(0, 3)
          const list = suggest.join(", ")
          winBack.push(customerMessage({ id: "win_back_message", label: { en: "Prepare a follow-up message with suggestions", ar: "جهّز رسالة متابعة مع اقتراحات" }, order_id: String(last.id), subject: `We would love to see you again`, category: "other", draft: draftOf("win_back", { biz: ctx.tenant.name ?? "us", items: suggest.length ? { en: `: ${list}`, ar: `: ${list}` } : "" }), target: { screen: "customers.detail", id: String(x.id) } }))
          break
        }
        const advice: Advice = {
          what: fill({ en: "{n} good customers have not been active for over {d} days.", ar: "{n} من العملاء الجيدين بلا نشاط منذ أكثر من {d} يومًا." }, { n: list.length, d: ctx.params.inactive_days }),
          why: { en: "Bringing back an existing customer costs far less than finding a new one.", ar: "استعادة عميل حالي أقل كلفة بكثير من إيجاد عميل جديد." },
          recommend: { en: "Send a short personal message to the top few, offering help or something new.", ar: "أرسل رسالة شخصية قصيرة لأهمهم، تعرض المساعدة أو جديدًا." },
          specialist: "sales", action: { en: "Open customers.", ar: "افتح العملاء." }, target: { screen: "customers.list" },
          supporting: [fact("Quiet customers", "عملاء منقطعون", list.length, "commerce_estimate"), fact("Quiet for", "منقطعون منذ", `${ctx.params.inactive_days}+ days`), ...(profit.size ? [fact("Gross profit from the top ones, this year", "إجمالي الربح من أبرزهم هذه السنة", topProfit.toFixed(3), "accounting")] : [])],
          prepared: [
            ...winBack,
            followupTask({ id: "win_back_customers", now: ctx.now, label: { en: "Add a task to contact the others", ar: "أضف مهمة للتواصل مع الباقين" }, title: "Win back quiet customers", detail: `Customers with ${ctx.params.min_orders}+ orders and no activity for ${ctx.params.inactive_days}+ days${profit.size ? ", most profitable first (from your books)" : ""}: ${top.map((x) => x.id).join(", ")}. Contact the top few personally.`, draft: draftOf("win_back", { biz: ctx.tenant.name ?? "us", items: "" }), priority: "normal", dueInDays: 3, target: { screen: "customers.list" } }),
          ].slice(0, 2),
        }
        breaches.push({ subject_key: `win_back:${monthKey(ctx.now)}`, subject_type: "business", subject_id: ctx.tenantId, severity: "info", data: { label: "Quiet customers", advice, kind: "win_back" } })
      }
    }
    const pairs = new Map<string, { a: string; b: string; n: number }>()
    for (const o of orders) {
      if (o.status === "canceled") continue
      const t: string[] = [...new Set<string>((o.items ?? []).map(nameOf).filter(Boolean))].sort().slice(0, 8)
      for (let i = 0; i < t.length; i++) for (let j = i + 1; j < t.length; j++) { const k = `${t[i]}|${t[j]}`; const p = pairs.get(k) ?? { a: t[i], b: t[j], n: 0 }; p.n++; pairs.set(k, p) }
    }
    const best = [...pairs.values()].sort((x, y) => y.n - x.n)[0]
    if (best && best.n >= 3) {
      const advice: Advice = {
        what: fill({ en: "{a} and {b} were bought together {n} times in the last 90 days.", ar: "{a} و{b} اشتُريا معًا {n} مرات خلال آخر 90 يومًا." }, { a: best.a, b: best.b, n: best.n }),
        why: { en: "Customers who buy one often welcome the other.", ar: "العملاء الذين يشترون أحدهما يرحبون غالبًا بالآخر." },
        recommend: { en: "Suggest the second product to customers who bought the first, or offer them as a bundle.", ar: "اقترح المنتج الثاني على من اشترى الأول، أو اعرضهما كحزمة." },
        specialist: "sales", action: { en: "Open products.", ar: "افتح المنتجات." }, target: { screen: "products.list" },
        supporting: [fact("Bought together", "اشتُريا معًا", best.n, "commerce_estimate"), fact("Window", "الفترة", "90 days")],
        prepared: [followupTask({ id: "cross_sell", now: ctx.now, label: { en: "A task to suggest this pairing, with a draft", ar: "مهمة لاقتراح هذا الثنائي مع مسودة" }, title: `Suggest ${best.b} to buyers of ${best.a}`, detail: `${best.a} and ${best.b} were bought together ${best.n} times in 90 days.`, draft: draftOf("repeat_purchase", { biz: ctx.tenant.name ?? "us", a: best.a, b: best.b }), priority: "low", dueInDays: 7, target: { screen: "products.list" } })],
      }
      breaches.push({ subject_key: `cross_sell:${monthKey(ctx.now)}`, subject_type: "business", subject_id: ctx.tenantId, severity: "info", data: { label: "Products bought together", advice, kind: "cross_sell" } })
    }
    return { breaches, decision: { quiet_customers: quiet, orders_scanned: orders.length, best_pair: best ? best.n : 0 } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A customer opportunity", ar: "فرصة مع العملاء" }, many: (n) => ({ en: `${n} customer opportunities`, ar: `${n} فرص مع العملاء` }) }, eps)
  },
  recommend: (_ctx, e) => (e.data?.kind === "cross_sell" && e.data?.advice ? adviceRecommendation("marketing", e.data.advice, [{ source: "orders.list", summary: "Most frequent product pair in the last 90 days" }]) : null),
})
