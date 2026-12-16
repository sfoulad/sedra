import { defineSkill } from "../engine"
import { transferQty } from "../ops-engines"
import { aadvice, fact, label, loadStock, obreach, onotice, otask } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: a location is short of an item while another location has plenty. Only for businesses with two or more stock locations that
 * hold the item. A transfer is two stock changes done by a person; only a task with the suggested quantity is prepared.
 */
export default defineSkill({
  key: "inventory.location_balancing",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Stock balancing between locations", ar: "موازنة المخزون بين المواقع" },
  description: {
    en: "Tells you when one location is short of an item while another has plenty, with the quantity worth moving, and prepares a task. Only for businesses with several stock locations.",
    ar: "ينبّهك عندما ينقص منتج في أحد المواقع بينما يتوفر بكثرة في موقع آخر، مع الكمية المقترح نقلها، ويجهّز مهمة. فقط للأعمال ذات المواقع المتعددة.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["inventory.location_balancing@1"],
  params: {
    short_units: { type: "integer", min: 0, max: 1000, default: 3, label: { en: "Short when at or below (units)", ar: "ناقص عند أو دون (وحدات)" }, help: { en: "A location with this many or fewer is short.", ar: "الموقع الذي لديه هذا العدد أو أقل يُعدّ ناقصًا." } },
    surplus_units: { type: "integer", min: 2, max: 10000, default: 15, label: { en: "Has plenty at or above (units)", ar: "متوفر بكثرة عند أو فوق (وحدات)" }, help: { en: "A location with at least this many can give some.", ar: "الموقع الذي لديه هذا العدد على الأقل يمكنه إعطاء بعضه." } },
    min_transfer: { type: "integer", min: 1, max: 1000, default: 2, label: { en: "Smallest transfer (units)", ar: "أصغر نقل (وحدات)" }, help: { en: "Smaller moves are not suggested.", ar: "لا تُقترح عمليات النقل الأصغر." } },
  },
  capabilities: ["inventory.levels.list", "inventory.stock_locations.list", "memory.assignments.save"],
  events: ["inventory.inventory-level.updated"],
  schedule: { every_minutes: 360 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const stock = await loadStock(ctx)
    if (!stock) return { breaches: [], decision: { stock_available: false } }
    const multi = stock.filter((s) => s.locations.length >= 2)
    if (!multi.length) return { breaches: [], decision: { multi_location: false } }
    const locs: any = await ctx.tryCall("inventory.stock_locations.list", {})
    const names = new Map<string, string>(((locs.ok ? (Array.isArray(locs.data) ? locs.data : locs.data?.locations ?? []) : []) as any[]).map((l) => [String(l.id), String(l.name)]))
    const nm = (id: string) => names.get(id) ?? "another location"
    const o = { short_units: Number(ctx.params.short_units), min: Number(ctx.params.min_transfer) }
    const breaches: Breach[] = []
    for (const s of multi) {
      const short = [...s.locations].sort((a, b) => a.available - b.available)[0]
      const donor = [...s.locations].sort((a, b) => b.available - a.available)[0]
      if (short.location_id === donor.location_id || short.available > o.short_units || donor.available < Number(ctx.params.surplus_units)) continue
      const qty = transferQty(donor.available, short.available, o)
      if (!qty) continue
      const name = label(s)
      const advice = aadvice({
        what: { en: `${name} is short at ${nm(short.location_id)} (${short.available} left) while ${nm(donor.location_id)} has ${donor.available}.`, ar: `${name} ناقص في ${nm(short.location_id)} (المتبقي ${short.available}) بينما لدى ${nm(donor.location_id)} ${donor.available}.` },
        why: { en: "Moving stock between your own locations avoids a stock-out without buying more.", ar: "نقل المخزون بين مواقعك يتجنب النفاد دون شراء المزيد." },
        recommend: { en: `Move about ${qty} units from ${nm(donor.location_id)} to ${nm(short.location_id)}.`, ar: `انقل نحو ${qty} وحدات من ${nm(donor.location_id)} إلى ${nm(short.location_id)}.` },
        action: { en: "Do the transfer and update both stock levels.", ar: "نفّذ النقل وحدّث مستويي المخزون." }, target: { screen: "reports.inventory" },
        supporting: [fact(`At ${nm(short.location_id)}`, `في ${nm(short.location_id)}`, short.available), fact(`At ${nm(donor.location_id)}`, `في ${nm(donor.location_id)}`, donor.available), fact("Suggested transfer", "النقل المقترح", qty)],
        prepared: [otask(ctx, { id: "transfer_stock", label: { en: "Add a task to move this stock", ar: "أضف مهمة لنقل هذا المخزون" }, title: `Move ${qty} x ${name}`.slice(0, 160), detail: `Move about ${qty} units of ${name} from ${nm(donor.location_id)} (${donor.available}) to ${nm(short.location_id)} (${short.available}). Update both stock levels after the move.`, priority: "normal", dueInDays: 2 })],
      })
      breaches.push(obreach(`balance:${s.variant_id}`, "variant", s.variant_id, "info", name, advice, { qty }))
    }
    return { breaches: breaches.slice(0, 10), decision: { multi_location: true, suggestions: breaches.length } }
  },
  notice: onotice({ en: "Stock can be moved between locations", ar: "يمكن نقل المخزون بين المواقع" }, (n) => ({ en: `${n} items can be moved between locations`, ar: `${n} منتجات يمكن نقلها بين المواقع` }), "info"),
})
