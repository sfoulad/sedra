import { defineSkill } from "../engine"
import { pagedOrders } from "../sales-kit"
import { aadvice, fact, label, loadStock, obreach, onotice, otask } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: stock reserved for no open order. Reserved units are compared with the units on open orders (not fulfilled, or partly
 * fulfilled: counted in full, which can only hide a stale reservation, never invent one). When the open orders cannot be read in full
 * the skill stays silent. The open-order read has NO date window (a reservation can be held by an order of any age), so the page cap
 * is the only way coverage can fail, and then the skill is silent. Core has no capability to release a reservation, so only a task is prepared and it says what to check.
 */
const PAGES = 5
export default defineSkill({
  key: "inventory.stale_reservations",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Stock held without an order", ar: "مخزون محجوز بلا طلب" },
  description: {
    en: "Finds items with more units reserved than open orders need, which keeps stock from being sold, and prepares a task to check them.",
    ar: "يجد المنتجات التي يزيد محجوزها عمّا تحتاجه الطلبات المفتوحة، مما يمنع بيع المخزون، ويجهّز مهمة لفحصها.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["inventory.stale_reservations@1"],
  params: {
    min_units: { type: "integer", min: 1, max: 1000, default: 2, label: { en: "Smallest excess to report (units)", ar: "أصغر زيادة للإبلاغ (وحدات)" }, help: { en: "Reserved units above what open orders need.", ar: "الوحدات المحجوزة فوق ما تحتاجه الطلبات المفتوحة." } },
  },
  capabilities: ["inventory.levels.list", "orders.list", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const stock = await loadStock(ctx)
    if (!stock) return { breaches: [], decision: { stock_available: false } }
    const candidates = stock.filter((s) => s.reserved > 0)
    if (!candidates.length) return { breaches: [], decision: { candidates: 0 } }
    const demand = new Map<string, number>()
    for (const status of ["not_fulfilled", "partially_fulfilled", "partially_shipped"]) {
      let orders: any[]
      try { orders = await pagedOrders(ctx, { fulfillment_status: status }, { pages: PAGES }) } catch { return { breaches: [], decision: { orders_available: false } } }
      if (orders.length >= PAGES * 100) return { breaches: [], decision: { orders_complete: false } }
      for (const o of orders) { if (o.status === "canceled") continue; for (const i of o.items ?? []) if (i.variant_id) demand.set(i.variant_id, (demand.get(i.variant_id) ?? 0) + Number(i.quantity ?? 0)) }
    }
    const min = Number(ctx.params.min_units)
    const stale = candidates.map((s) => ({ s, excess: s.reserved - (demand.get(s.variant_id) ?? 0) })).filter((x) => x.excess >= min).sort((a, b) => b.excess - a.excess).slice(0, 10)
    const breaches: Breach[] = stale.map(({ s, excess }) => {
      const name = label(s)
      const advice = aadvice({
        what: { en: `${name}: ${s.reserved} units are reserved but open orders need only ${s.reserved - excess}.`, ar: `${name}: ${s.reserved} وحدات محجوزة لكن الطلبات المفتوحة تحتاج ${s.reserved - excess} فقط.` },
        why: { en: "Reserved stock cannot be sold. A reservation left behind by a cancelled or changed order hides stock you actually have.", ar: "المخزون المحجوز لا يمكن بيعه. الحجز المتبقي من طلب ملغى أو معدّل يخفي مخزونًا متوفرًا فعلًا." },
        recommend: { en: "Check the recent cancelled and changed orders for this item. Sedra cannot release a reservation for you.", ar: "افحص الطلبات الملغاة والمعدّلة مؤخرًا لهذا المنتج. لا يستطيع النظام تحرير الحجز نيابةً عنك." },
        action: { en: "Check the orders and correct the stock if needed.", ar: "افحص الطلبات وصحّح المخزون عند اللزوم." }, target: { screen: "reports.inventory" },
        supporting: [fact("Reserved", "المحجوز", s.reserved), fact("Needed by open orders", "المطلوب للطلبات المفتوحة", s.reserved - excess), fact("Possibly stale (units)", "محتمل أنه قديم (وحدات)", excess)],
        prepared: [otask(ctx, { id: "check_reservations", label: { en: "Add a task to check these reservations", ar: "أضف مهمة لفحص هذه الحجوزات" }, title: `Check reserved stock of ${name}`.slice(0, 160), detail: `${s.reserved} units are reserved but open orders need ${s.reserved - excess}. Look for cancelled or changed orders of this item and correct the stock if a reservation was left behind.`, priority: "low", dueInDays: 5 })],
      })
      return obreach(`stale_reservation:${s.variant_id}`, "variant", s.variant_id, "info", name, advice, { excess })
    })
    return { breaches, decision: { candidates: candidates.length, stale: breaches.length } }
  },
  notice: onotice({ en: "Stock may be held without an order", ar: "قد يكون مخزون محجوزًا بلا طلب" }, (n) => ({ en: `${n} items may be held without an order`, ar: `${n} منتجات قد تكون محجوزة بلا طلب` }), "info"),
})
