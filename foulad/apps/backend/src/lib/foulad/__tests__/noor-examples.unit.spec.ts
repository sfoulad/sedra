jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import * as fs from "fs"
import * as path from "path"
import "../capabilities"
import { getSkill } from "../workforce"
import { resolveParams } from "../workforce/params"
import { rebuildPrepared } from "../workforce/actions"
import { isKnownTarget } from "../workforce/targets"
import { DATASET, occurrencesIn } from "../calendar"

/**
 * Published examples of Noor's (marketing) notifications for the Apple integration: the real output of each skill's evaluate and notice
 * builders on synthetic data, with placeholder action ids (wfact_example_N). Regenerate with WRITE_FIXTURES=1.
 */
const FIXTURE = path.resolve(__dirname, "../../../../../../docs/contracts/noor-notification-examples.json")
const now = new Date("2026-12-11T10:00:00Z")
const tenant = { id: "ten_example", name: "Example Gifts", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
const AR = /[؀-ۿ]/

function ctxFor(key: string, answers: Record<string, any>, at = now) {
  const skill = getSkill(key)!
  const sent: any[] = []
  const ans = (cap: string, i: any) => (typeof answers[cap] === "function" ? answers[cap](i) : answers[cap])
  const ctx: any = {
    now: at, tenant, tenantId: "ten_example", params: resolveParams(skill, {}), run: { id: "run_example", dry_run: false },
    openEpisodes: async () => new Map(), openedAt: async () => new Map(), call: async (cap: string, i: any) => ans(cap, i),
    tryCall: async (cap: string, i: any) => { const d = ans(cap, i); return d === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: d } },
    notify: async (n: any) => { sent.push(n); return 1 },
  }
  return { skill, ctx, sent }
}
const bind = async (n: any) => { let seq = 0; return rebuildPrepared(n.data ?? {}, (_i: number, p: any) => ({ id: `wfact_example_${++seq}`, kind: String(p.id), status: "prepared", expires_at: new Date(now.getTime() + 7 * 864e5) })) }
async function example(key: string, answers: Record<string, any>, label: string) {
  const { skill, ctx } = ctxFor(key, answers)
  const ev = await skill.evaluate!(ctx)
  const eps = ev.breaches.map((b: any) => ({ data: b.data, subject_key: b.subject_key, subject_id: b.subject_id, severity: b.severity }))
  const n = skill.notice!(ctx, "opened", eps)!
  const d: any = await bind(n)
  return { skill_key: key, example: label, subjects: ev.breaches.map((b: any) => b.subject_key), severity: n.severity, title: n.title, body: n.body, data: { type: "workforce", specialist: "marketing", skill_key: key, route: "business.workforce.specialist", ...d } }
}
const occ = (key: string, year: number) => {
  const ev: any = DATASET.events.find((e) => e.key === key)!
  const o = occurrencesIn(ev.recurrence, year)[0]
  return { occurrence_id: `occ_example_${key}`, event_key: key, name: ev.name, country: "BH", starts_on: o.starts_on, ends_on: o.ends_on, timezone: "Asia/Bahrain", starts_at: `${o.starts_on}T00:00:00Z`, ends_at: `${o.ends_on}T23:59:59Z`, status: ev.tentative ? "tentative" : "confirmed", confidence: ev.recurrence.type === "hijri" ? "computed" : "fixed", tier: ev.tier, lead_days: ev.lead_days, days_until: Math.round((Date.parse(`${o.starts_on}T00:00:00Z`) - Date.parse("2026-12-11T00:00:00Z")) / 864e5), in_lead_window: true, suggested_packs: ev.suggested_packs }
}
const product = (id: string, o: any = {}) => ({ id, title: `Product ${id}`, status: "published", description: "A solid description of the product that is long enough.", title_ar: "منتج", description_ar: "وصف", images: ["https://media.sedra.one/example.jpg"], thumbnail: null, categories: [{ id: "cat_1", name: "Gifts" }], options: [{ title: "Size", values: ["S", "M"] }], ...o })
const validate = (i: any) => ({ valid: true, warnings: [], normalized_patch: { ...i } })

async function build() {
  const nd = occ("bh_national_day", 2026)
  const cal = (items: any[]) => ({ "calendar.upcoming": { items }, "campaigns.opportunities.list": { opportunities: [] }, "campaigns.list": { campaigns: [] }, "website.status": { published: true }, "website.get": { draft: { announcement: null } } })
  const out = [
    await example("marketing.product_content_check", { "catalog.products.search": { count: 3, products: [product("prod_example_1", { images: [] }), product("prod_example_2", { description: "short", title_ar: null, description_ar: null }), product("prod_example_3")] }, "catalog.products.validate_text": validate }, "several products (target lists the exact ids; each product has its own target and prepared actions)"),
    await example("marketing.product_content_check", { "catalog.products.search": { count: 1, products: [product("prod_example_4", { images: [] })] } }, "one product, photo only (per-product target, task)"),
    await example("marketing.seasonal_campaign_preview", cal([nd]), "Bahrain National Day, 5 days ahead"),
    await example("marketing.seasonal_campaign_preview", cal([{ ...occ("ramadan", 2027), days_until: 12 }]), "Ramadan (approximate date)"),
    await example("marketing.campaign_review", { "campaigns.list": { campaigns: [{ id: "cmp_example_1", title: "Bahrain National Day", state: "draft", revision: 2, starts_at: "2026-12-16T00:00:00Z", ends_at: "2026-12-18T00:00:00Z", updated_at: "2026-12-10T08:00:00Z" }] } }, "draft campaign waiting"),
    await example("marketing.website_draft_review", { "website.get": { has_unpublished_changes: true, published_version: 3, draft_revision: "rev_example", draft_changed_by: { type: "user", at: "2026-12-09T08:00:00Z" } }, "website.diff": { settings: ["announcement"], home: { added: [], changed: [] }, pages: { added: [] } } }, "website draft with unpublished changes"),
    await example("marketing.storefront_health", { "website.get": { published_version: 2, published_state: "live", published_at: "2026-08-01T00:00:00Z", has_unpublished_changes: false, draft: { home: { sections: [{ type: "hero" }, { type: "product_collection" }] }, seo: { description: "We sell gifts." } } } }, "published site not refreshed"),
    await example("marketing.seasonal_offer_draft", { "campaigns.opportunities.list": { opportunities: [{ id: "opp_example_1", status: "open", days_until: 5, event: { key: "bh_national_day", starts_on: "2026-12-16", name: nd.name }, offer: { up_to_pct: 15 } }] }, "promotions.list": [] }, "draft offer where a maximum discount is set"),
    await example("marketing.promotion_performance", { "promotions.list": [{ id: "promo_example_1", code: "EXAMPLE-SPRING10", status: "active", created_at: "2026-08-01T00:00:00Z" }], "promotions.performance": { promotions: [] } }, "active code nobody used"),
    await example("marketing.sales_opportunities", { "reports.product_performance": (i: any) => ({ products: [{ product_id: "prod_example_5", title: "Rose box", units: i.from < "2026-11-01" ? 4 : 12, currency_code: "bhd" }] }), "catalog.products.get": { id: "prod_example_5", title: "Rose box", status: "published", stock_state: "in_stock" } }, "product with rising sales"),
  ]
  const { skill, ctx, sent } = ctxFor("marketing.seasonal_outlook", { "calendar.upcoming": { items: [nd, occ("ramadan", 2027)] } }, new Date("2026-12-01T06:00:00Z"))
  await skill.run!(ctx)
  out.push({ skill_key: "marketing.seasonal_outlook", example: "monthly outlook", subjects: ["scheduled"], severity: sent[0].severity, title: sent[0].title, body: sent[0].body, data: { type: "workforce", specialist: "marketing", skill_key: "marketing.seasonal_outlook", route: "business.workforce.specialist", ...sent[0].data } } as any)
  return out
}

describe("Noor notification examples", () => {
  it("every example is bilingual, links only known screens and prepares only the documented capabilities", async () => {
    const allowed = ["memory.assignments.save", "catalog.products.update", "campaigns.create", "campaigns.opportunities.convert", "website.update_draft", "campaigns.preview_link", "campaigns.schedule", "website.preview_link", "website.publish", "promotions.create", "promotions.set_status"]
    for (const x of await build()) {
      expect(x.title.ar).toMatch(AR)
      expect(x.body.ar).toMatch(AR)
      const d: any = x.data
      const screens = new Set<string>()
      if (d.target) screens.add(d.target.screen)
      for (const a of d.advice ?? []) { if (a.target) screens.add(a.target.screen); for (const p of a.prepared ?? []) { if (p.target) screens.add(p.target.screen); expect(p.id).toMatch(/^wfact_example_/); expect(allowed).toContain(p.capability) } }
      for (const s of screens) expect(isKnownTarget(s)).toBe(true)
    }
  })
  it("matches the published examples file (regenerate with WRITE_FIXTURES=1)", async () => {
    const doc = { note: "Real output of Noor's skills with synthetic data and placeholder action ids (wfact_example_N). Dates come from the Commerce Calendar; Hijri dates are marked approximate. Production ids are wfact_<uuid>. Publishing and scheduling are prepared as approvals (requires_approval true); Noor never publishes.", generated_for: "2026-12-11", examples: await build() }
    const text = JSON.stringify(doc, null, 2) + "\n"
    if (process.env.WRITE_FIXTURES === "1") { fs.mkdirSync(path.dirname(FIXTURE), { recursive: true }); fs.writeFileSync(FIXTURE, text) }
    expect(fs.readFileSync(FIXTURE, "utf8")).toBe(text)
  })
})
