jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { assertLeastPrivilege, getSkill, listSkills, specialistActor } from "../workforce"
import { resolveParams } from "../workforce/params"
import { defaultFor, defaultProblems } from "../workforce/defaults"
import { isKnownTarget } from "../workforce/targets"
import { applyEdits, editableOf, rebuildPrepared } from "../workforce/actions"
import { MOMENTS, momentOf } from "../workforce/marketing-moments"
import { suggestDescriptions } from "../workforce/marketing-kit"
import { DATASET, occurrencesIn } from "../calendar"
import { getCapability } from "../registry"
import { enrich } from "../notification-meta"

const AR = /[؀-ۿ]/
const now = new Date("2026-12-11T10:00:00Z")
const tenant = { id: "ten_1", name: "Gulf Gifts", currency: "bhd", timezone: "Asia/Bahrain", default_locale: "en", is_test: false, created_at: "2026-10-01T00:00:00Z", status: "active" }
export const NOOR = ["marketing.product_content_check", "marketing.seasonal_campaign_preview", "marketing.campaign_review", "marketing.website_draft_review", "marketing.storefront_health", "marketing.seasonal_offer_draft", "marketing.promotion_performance", "marketing.sales_opportunities", "marketing.seasonal_outlook"]
const NEVER = ["website.publish", "campaigns.schedule", "campaigns.cancel", "promotions.create", "promotions.set_status", "catalog.products.update", "website.update_draft", "website.apply_template", "campaigns.create", "website.preview_link", "campaigns.preview_link"]

function fake(key: string, o: { caps?: Record<string, any>; params?: Record<string, any>; open?: string[]; at?: Date } = {}) {
  const skill = getSkill(key)!
  const calls: any[] = [], notified: any[] = []
  const answer = (cap: string, input: any) => { const a = o.caps?.[cap]; return typeof a === "function" ? a(input) : a }
  const ctx: any = {
    now: o.at ?? now, tenant, tenantId: "ten_1", params: resolveParams(skill, o.params ?? {}), run: { id: "run_1", dry_run: false },
    openEpisodes: async () => new Map((o.open ?? []).map((k) => [k, {}])), openedAt: async () => new Map(),
    call: async (cap: string, i: any) => { calls.push({ cap, i }); return answer(cap, i) },
    tryCall: async (cap: string, i: any) => { calls.push({ cap, i }); const d = answer(cap, i); return d === undefined ? { ok: false, error: { code: "refused" } } : { ok: true, data: d } },
    notify: async (n: any, to: string, d: any) => { notified.push({ n, to, d }); return 1 },
  }
  return { ctx, skill, calls, notified }
}
const eps = (bs: any[]) => bs.map((b) => ({ subject_key: b.subject_key, subject_id: b.subject_id, data: b.data }))
const screens = (n: any) => { const d = n.data ?? {}; const s = new Set<string>(); if (d.target) s.add(d.target.screen); for (const a of d.advice ?? []) { if (a.target) s.add(a.target.screen); for (const p of a.prepared ?? []) if (p.target) s.add(p.target.screen) } return s }
const item = (key: string, year: number, extra: any = {}) => {
  const ev: any = DATASET.events.find((e) => e.key === key)!
  const occ = occurrencesIn(ev.recurrence, year)[0]
  const days = Math.round((Date.parse(`${occ.starts_on}T00:00:00Z`) - Date.parse("2026-12-11T00:00:00Z")) / 864e5)
  return { occurrence_id: `occ_${key}`, event_key: key, name: ev.name, country: "BH", starts_on: occ.starts_on, ends_on: occ.ends_on, timezone: "Asia/Bahrain", starts_at: `${occ.starts_on}T00:00:00Z`, ends_at: `${occ.ends_on}T23:59:59Z`, status: ev.tentative ? "tentative" : "confirmed", confidence: ev.recurrence.type === "hijri" ? "computed" : "fixed", tier: ev.tier, lead_days: ev.lead_days, days_until: days, in_lead_window: true, suggested_packs: ev.suggested_packs, ...extra }
}

describe("Noor: registration, defaults and least privilege", () => {
  it("every Noor skill is safe, default-on, bilingual, marketing, declares no write that a person must run", () => {
    for (const k of NOOR) {
      const s = getSkill(k)!
      expect(s).toBeDefined()
      expect(s.specialist).toBe("marketing")
      expect(() => assertLeastPrivilege(s)).not.toThrow()
      expect(defaultFor(k)).toMatchObject({ classification: "safe", default: "on" })
      expect(defaultFor(k)!.reason).toMatch(/no AI spend/)
      for (const t of [s.title, s.description, s.triggers_text]) { expect(t.en.trim()).toBeTruthy(); expect(t.ar).toMatch(AR); expect(t.ar).not.toMatch(/\u0633\u062F\u0631\u0629/) }
      expect(specialistActor("ten_1", s).platformAdmin).toBe(false)
      for (const c of s.capabilities) expect(NEVER).not.toContain(c)
    }
    expect(defaultProblems()).toEqual([])
    expect(listSkills().filter((s) => s.specialist === "marketing").map((s) => s.key).sort()).toEqual([...NOOR].sort())
  })
  it("the moments table is bilingual, short enough for an announcement and every key exists in the calendar", () => {
    for (const m of MOMENTS) {
      expect(DATASET.events.some((e) => e.key === m.key)).toBe(true)
      expect(m.greeting.en.length).toBeLessThanOrEqual(90)
      expect(m.greeting.ar.length).toBeLessThanOrEqual(90)
      expect(m.greeting.ar).toMatch(AR)
      for (const p of m.prepare) expect(p.ar).toMatch(AR)
    }
    expect(momentOf("bh_national_day")).toBeTruthy()
  })
  it("Bahrain National Day is 16-17 December and Ramadan and Eid are computed as approximate", () => {
    const nd: any = DATASET.events.find((e) => e.key === "bh_national_day")
    expect(occurrencesIn(nd.recurrence, 2026)).toEqual([{ starts_on: "2026-12-16", ends_on: "2026-12-17" }])
    for (const k of ["ramadan", "eid_al_fitr", "eid_al_adha"]) expect((DATASET.events.find((e) => e.key === k) as any).tentative).toBe(true)
    const r = occurrencesIn((DATASET.events.find((e) => e.key === "ramadan") as any).recurrence, 2027)[0]
    expect(r.starts_on >= "2027-02-06" && r.starts_on <= "2027-02-10").toBe(true)
  })
})

describe("marketing.product_content_check: the known defect (notice-only error screen) is fixed", () => {
  const product = (id: string, o: any = {}) => ({ id, title: `Product ${id}`, status: "published", description: "A solid description of the product that is long enough.", title_ar: "منتج", description_ar: "وصف", images: ["https://media/x.jpg"], thumbnail: null, categories: [{ id: "c", name: "Gifts" }], options: [{ title: "Size", values: ["S", "M"] }], ...o })
  const validate = (i: any) => ({ valid: true, warnings: [], normalized_patch: { ...i } })
  const base = { "catalog.products.search": { count: 3, products: [product("p1", { images: [] }), product("p2", { description: "short", title_ar: null, description_ar: null }), product("p3")] }, "catalog.products.validate_text": validate }

  it("the opened notice carries a known target, the exact product ids, per-product targets and prepared actions", async () => {
    const { ctx, skill } = fake("marketing.product_content_check", { caps: base })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches.map((b) => b.subject_id).sort()).toEqual(["p1", "p2"])
    const n = skill.notice!(ctx, "opened", eps(ev.breaches))!
    // The regression: the notice used to have no data at all, so the app had nothing to open.
    expect(n.data).toBeDefined()
    const d: any = n.data
    expect(isKnownTarget(d.target.screen)).toBe(true)
    expect(d.target).toMatchObject({ screen: "catalog.products", id: null })
    expect([...d.target.ids].sort()).toEqual(["p1", "p2"])
    expect(d.affected_products.map((x: any) => x.id).sort()).toEqual(["p1", "p2"])
    expect(d.advice).toHaveLength(2)
    for (const a of d.advice) { expect(isKnownTarget(a.target.screen)).toBe(true); expect(a.target.id).toMatch(/^p[12]$/); expect(a.prepared.length).toBeGreaterThan(0) }
    for (const s of screens(n)) expect(isKnownTarget(s)).toBe(true)
    expect(d.batch_preview.products.find((x: any) => x.id === "p2").suggested_description).toContain("Gifts")
    // What the device receives after the notification pipeline: the target survives and is not the inbox fallback.
    const sent: any = await enrich(undefined, { title: n.title.en, body: n.body.en, data: { type: "workforce", tenant_id: "ten_1", specialist: "marketing", ...d } })
    expect(sent.data.target.screen).toBe("catalog.products")
  })
  it("one product gets a per-product target with its id", async () => {
    const { ctx, skill } = fake("marketing.product_content_check", { caps: { ...base, "catalog.products.search": { count: 1, products: [product("p1", { images: [] })] } } })
    const ev = await skill.evaluate!(ctx)
    const n: any = skill.notice!(ctx, "opened", eps(ev.breaches))!
    expect(n.title.en).toBe("A product needs content")
    expect(n.data.target).toEqual({ screen: "catalog.products", id: "p1" })
    expect(n.data.advice[0].prepared[0].capability).toBe("memory.assignments.save")
  })
  it("suggests English and Arabic descriptions only from the product's own data, validated, editable, and never a translated name", async () => {
    const { ctx, skill, calls } = fake("marketing.product_content_check", { caps: base })
    const b: any = (await skill.evaluate!(ctx)).breaches.find((x) => x.subject_id === "p2")
    const prep = b.data.advice.prepared
    expect(prep.map((p: any) => p.id)).toEqual(["improve_product_text", "add_arabic_name"])
    expect(prep[0]).toMatchObject({ capability: "catalog.products.update", requires_approval: false })
    expect(prep[0].input.description).toContain("Product p2")
    expect(prep[0].input.description).toContain("Size: S, M")
    expect(prep[0].input.description_ar).toBeUndefined()
    expect(prep[1].input).toEqual({ id: "p2", title_ar: "" })
    expect(calls.some((c) => c.cap === "catalog.products.validate_text" && c.i.id === "p2")).toBe(true)
    // Editable and allow-listed: the Arabic name must be written before the action can run; ids and status cannot be edited.
    expect(editableOf("catalog.products.update", prep[1].input)).toEqual([expect.objectContaining({ field: "title_ar", required: true, empty: true })])
    expect(() => applyEdits("catalog.products.update", prep[1].input, undefined)).toThrow(/title_ar/)
    expect(applyEdits("catalog.products.update", prep[1].input, { title_ar: "كوب" }).title_ar).toBe("كوب")
    expect(() => applyEdits("catalog.products.update", prep[0].input, { status: "published" })).toThrow()
    expect(applyEdits("catalog.products.update", prep[0].input, { description: "A better English description of the mug." }).description).toBe("A better English description of the mug.")
  })
  it("never puts English into an Arabic field: with an Arabic name the Arabic description uses only Arabic parts, without it none is prepared", () => {
    const p = { title: "Mug", title_ar: "كوب", categories: [{ name: "Gifts" }, { name: "هدايا" }], options: [{ title: "Size", values: ["S", "M"] }, { title: "اللون", values: ["أحمر"] }] }
    const s = suggestDescriptions(p, "Gulf Gifts")!
    expect(s.description_ar).toBe("كوب. الفئة: هدايا. اللون: أحمر. اطلب عبر الإنترنت.")
    expect(s.description_ar).not.toMatch(/[A-Za-z]/)
    expect(suggestDescriptions({ ...p, title_ar: null }, "Shop")!.description_ar).toBeNull()
    expect(suggestDescriptions({ ...p, title_ar: "Mug" }, "Shop")!.description_ar).toBeNull()
  })
  it("check_translation stays quiet for a catalogue with no Arabic at all, unless Arabic is the default language", async () => {
    const eng = (id: string) => product(id, { title_ar: null, description_ar: null })
    const caps = { "catalog.products.search": { count: 2, products: [eng("e1"), eng("e2")] }, "catalog.products.validate_text": validate }
    const quiet = fake("marketing.product_content_check", { caps })
    expect((await quiet.skill.evaluate!(quiet.ctx)).breaches).toEqual([])
    const arDefault = fake("marketing.product_content_check", { caps })
    arDefault.ctx.tenant = { ...tenant, default_locale: "ar" }
    expect((await arDefault.skill.evaluate!(arDefault.ctx)).breaches).toHaveLength(2)
    const some = fake("marketing.product_content_check", { caps: { ...caps, "catalog.products.search": { count: 2, products: [eng("e1"), product("e2")] } } })
    expect((await some.skill.evaluate!(some.ctx)).breaches.map((b) => b.subject_id)).toEqual(["e1"])
  })
  it("every capability string the marketing skills reference is registered", () => {
    for (const k of NOOR) {
      const s = getSkill(k)!
      for (const c of s.capabilities) expect({ k, c, registered: !!getCapability(c) }).toEqual({ k, c, registered: true })
    }
    expect(getCapability("promotions.performance")).toBeTruthy()
  })
  it("a suggestion that fails validation is dropped, not offered", async () => {
    const { ctx, skill } = fake("marketing.product_content_check", { caps: { ...base, "catalog.products.validate_text": { valid: false, issues: [{ code: "x" }] } } })
    const b: any = (await skill.evaluate!(ctx)).breaches.find((x) => x.subject_id === "p2")
    expect(b.data.advice.prepared.map((p: any) => p.id)).toEqual(["add_arabic_name"])
    expect(b.data.suggestion).toBeNull()
  })
  it("raises at most max_new_per_run new products and keeps open ones", async () => {
    const many = Array.from({ length: 12 }, (_, i) => product(`q${String(i).padStart(2, "0")}`, { images: [] }))
    const { ctx, skill } = fake("marketing.product_content_check", { caps: { ...base, "catalog.products.search": { count: 12, products: many } }, params: { max_new_per_run: 3 }, open: ["marketing.product_content:q11"] })
    const ev = await skill.evaluate!(ctx)
    expect(ev.breaches).toHaveLength(4)
    expect(ev.breaches.map((b) => b.subject_id)).toContain("q11")
    expect(ev.breaches.every((b) => b.subject_key.startsWith("marketing."))).toBe(true)
    expect(ev.decision).toMatchObject({ needing_content: 12, raised_now: 3 })
  })
  it("a fixed product is not reported and Arabic is not judged when the search does not report it", async () => {
    const { ctx, skill } = fake("marketing.product_content_check", { caps: { "catalog.products.search": { count: 1, products: [product("p9", { title_ar: undefined, description_ar: undefined })] } } })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
  it("prepared actions bind with server ids and keep their targets", async () => {
    const { ctx, skill } = fake("marketing.product_content_check", { caps: base })
    const n: any = skill.notice!(ctx, "opened", eps((await skill.evaluate!(ctx)).breaches))!
    let seq = 0
    const out: any = await rebuildPrepared(n.data, (_i: number, p: any) => ({ id: `wfact_${++seq}`, kind: p.id, status: "prepared", expires_at: now }))
    expect(out.prepared_actions.every((a: any) => /^wfact_/.test(a.id) && a.target.id)).toBe(true)
  })
  it("suggestDescriptions says nothing without a title and never invents facts", () => {
    expect(suggestDescriptions({ title: "" }, "Shop")).toBeNull()
    expect(suggestDescriptions({ title: "Mug" }, "")!.description).toBe("Mug. Order online.")
  })
})

describe("marketing.seasonal_campaign_preview", () => {
  const nd = item("bh_national_day", 2026)
  const caps = (extra: any = {}) => ({ "calendar.upcoming": { items: [nd] }, "campaigns.opportunities.list": { opportunities: [] }, "campaigns.list": { campaigns: [] }, "website.status": { published: true }, "website.get": { draft: { announcement: null } }, ...extra })
  it("is silent when the calendar is not available", async () => {
    const { ctx, skill } = fake("marketing.seasonal_campaign_preview", { caps: {} })
    expect((await skill.evaluate!(ctx)).breaches).toEqual([])
  })
  it("prepares a draft campaign and a draft website announcement for National Day 5 days ahead, never publishing", async () => {
    const { ctx, skill } = fake("marketing.seasonal_campaign_preview", { caps: caps() })
    const ev = await skill.evaluate!(ctx)
    expect(nd.days_until).toBe(5)
    expect(ev.breaches).toHaveLength(1)
    const b: any = ev.breaches[0]
    expect(b.subject_key).toBe("marketing.seasonal:bh_national_day:2026-12-16")
    expect(b.data.moment).toMatchObject({ starts_on: "2026-12-16", ends_on: "2026-12-17", approximate: false })
    expect(b.data.advice.prepared.map((p: any) => p.capability)).toEqual(["campaigns.create", "website.update_draft"])
    expect(b.data.advice.prepared[0].input).toMatchObject({ occurrence_id: "occ_bh_national_day", pack_id: "bh-national-day", pack_version: 1 })
    expect(b.data.advice.prepared.every((p: any) => p.requires_approval === false)).toBe(true)
    expect(JSON.stringify(b.data)).not.toMatch(/website\.publish|campaigns\.schedule/)
    expect(b.data.advice.prepared[1].input.patch.announcement.en.length).toBeLessThanOrEqual(90)
    const n: any = skill.notice!(ctx, "opened", eps(ev.breaches))!
    for (const s of screens(n)) expect(isKnownTarget(s)).toBe(true)
    expect(editableOf("campaigns.create", b.data.advice.prepared[0].input).map((f: any) => f.field)).toEqual(["title"])
  })
  it("uses the open proposal when there is one and skips a dismissed, scheduled or already drafted moment", async () => {
    const open = { id: "opp_1", status: "open", occurrence_id: nd.occurrence_id, products: [{}, {}], offer: null, overlay: { announcement: { en: "From the proposal", ar: "من الاقتراح" } } }
    const a = fake("marketing.seasonal_campaign_preview", { caps: caps({ "campaigns.opportunities.list": { opportunities: [open] } }) })
    const b: any = (await a.skill.evaluate!(a.ctx)).breaches[0]
    expect(b.data.advice.prepared[0]).toMatchObject({ capability: "campaigns.opportunities.convert", input: { id: "opp_1" } })
    expect(b.data.advice.prepared[1].input.patch.announcement.en).toBe("From the proposal")
    for (const o of [{ caps: caps({ "campaigns.opportunities.list": { opportunities: [{ ...open, status: "dismissed" }] } }) }, { caps: caps({ "campaigns.list": { campaigns: [{ occurrence_id: nd.occurrence_id, state: "scheduled" }] } }) }, { caps: caps({ "campaigns.list": { campaigns: [{ occurrence_id: nd.occurrence_id, state: "draft" }] } }) }]) {
      const f = fake("marketing.seasonal_campaign_preview", o)
      expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
    }
  })
  it("does not prepare an announcement over a draft announcement that already exists, and says so", async () => {
    const f = fake("marketing.seasonal_campaign_preview", { caps: caps({ "website.get": { draft: { announcement: { en: "Our own wording", ar: "صياغتنا" } } } }) })
    const b: any = (await f.skill.evaluate!(f.ctx)).breaches[0]
    expect(b.data.advice.prepared.map((p: any) => p.capability)).toEqual(["campaigns.create"])
    expect(b.data.advice.recommend.en).toMatch(/already has an announcement/)
    expect(b.data.advice.recommend.ar).toMatch(AR)
    const unreadable = fake("marketing.seasonal_campaign_preview", { caps: caps({ "website.get": undefined }) })
    expect(((await unreadable.skill.evaluate!(unreadable.ctx)).breaches[0].data as any).advice.prepared.map((p: any) => p.capability)).toEqual(["campaigns.create"])
  })
  it("labels Hijri moments approximate and does not draft the website when it is not published", async () => {
    const rm = item("ramadan", 2027)
    const f = fake("marketing.seasonal_campaign_preview", { caps: caps({ "calendar.upcoming": { items: [{ ...rm, days_until: 10 }] }, "website.status": { published: false } }) })
    const b: any = (await f.skill.evaluate!(f.ctx)).breaches[0]
    expect(b.data.moment.approximate).toBe(true)
    expect(b.data.advice.why.en).toMatch(/Approximate/)
    expect(b.data.advice.why.ar).toMatch(/تقريبي/)
    expect(b.data.advice.prepared.map((p: any) => p.capability)).toEqual(["campaigns.create"])
  })
  it("ignores moments outside the window and events with no playbook", async () => {
    const f = fake("marketing.seasonal_campaign_preview", { caps: caps({ "calendar.upcoming": { items: [{ ...nd, days_until: 40 }, { ...nd, event_key: "business_anniversary" }] } }) })
    expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
  })
})

describe("marketing.campaign_review and marketing.website_draft_review", () => {
  it("campaign review prepares the preview link and the scheduling approval for the exact revision", async () => {
    const c = { id: "cmp_1", title: "National Day", state: "draft", revision: 3, starts_at: "2026-12-16T00:00:00Z", ends_at: "2026-12-18T00:00:00Z", updated_at: "2026-12-10T00:00:00Z" }
    const f = fake("marketing.campaign_review", { caps: { "campaigns.list": { campaigns: [c, { ...c, id: "cmp_2", updated_at: "2026-12-11T09:00:00Z" }, { ...c, id: "cmp_3", ends_at: "2026-12-01T00:00:00Z" }] } } })
    const ev = await f.skill.evaluate!(f.ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["marketing.campaign_review:cmp_1:3"])
    const p = (ev.breaches[0].data as any).advice.prepared
    expect(p.map((x: any) => [x.capability, x.requires_approval])).toEqual([["campaigns.preview_link", false], ["campaigns.schedule", true]])
    expect(p[1].input).toEqual({ id: "cmp_1", if_revision: 3 })
    const none = fake("marketing.campaign_review", { caps: {} })
    expect((await none.skill.evaluate!(none.ctx)).breaches).toEqual([])
  })
  it("website draft review prepares the preview link and the publishing approval, after a grace period, and never for a never-published site", async () => {
    const w = (o: any = {}) => ({ "website.get": { has_unpublished_changes: true, published_version: 4, draft_revision: "rev9", draft_changed_by: { type: "user", at: "2026-12-09T10:00:00Z" }, ...o }, "website.diff": { settings: ["announcement"], home: { added: [], changed: [] }, pages: { added: [] } } })
    const f = fake("marketing.website_draft_review", { caps: w() })
    const ev = await f.skill.evaluate!(f.ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["marketing.website_draft:rev9"])
    expect((ev.breaches[0].data as any).advice.prepared.map((x: any) => [x.capability, x.requires_approval])).toEqual([["website.preview_link", false], ["website.publish", true]])
    const a: any = (ev.breaches[0].data as any).advice
    expect(a.what.en).toContain("announcement")
    expect(a.what.ar).toContain("الإعلان")
    for (const o of [{ draft_changed_by: { type: "user", at: "2026-12-11T08:00:00Z" } }, { published_version: null }, { has_unpublished_changes: false }]) {
      const g = fake("marketing.website_draft_review", { caps: w(o) })
      expect((await g.skill.evaluate!(g.ctx)).breaches).toEqual([])
    }
  })
})

describe("marketing.storefront_health", () => {
  const site = (o: any = {}) => ({ "website.get": { published_version: 2, published_state: "live", published_at: "2026-06-01T00:00:00Z", has_unpublished_changes: false, draft: { home: { sections: [{ type: "hero" }, { type: "product_collection" }] }, seo: { description: "We sell gifts." } }, ...o } })
  it("flags a stale site, missing sections and no search description, with a task", async () => {
    const f = fake("marketing.storefront_health", { caps: site({ draft: { home: { sections: [{ type: "text" }] }, seo: {} } }) })
    const ev = await f.skill.evaluate!(f.ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["marketing.storefront:stale", "marketing.storefront:sections:hero+products", "marketing.storefront:seo"])
    for (const b of ev.breaches) expect((b.data as any).advice.prepared[0].capability).toBe("memory.assignments.save")
  })
  it("is silent for a healthy site, an offline or never-published one, and without the website", async () => {
    for (const caps of [site({ published_at: "2026-12-01T00:00:00Z" }), site({ published_state: "unpublished" }), site({ published_version: null }), {}]) {
      const f = fake("marketing.storefront_health", { caps })
      expect((await f.skill.evaluate!(f.ctx)).breaches).toEqual([])
    }
  })
})

describe("marketing.seasonal_offer_draft", () => {
  const opp = (offer: any) => ({ id: "opp_1", status: "open", days_until: 5, event: { key: "bh_national_day", starts_on: "2026-12-16", name: { en: "Bahrain National Day", ar: "العيد الوطني البحريني" } }, offer })
  it("prepares a DRAFT code only where a maximum discount is set", async () => {
    const f = fake("marketing.seasonal_offer_draft", { caps: { "campaigns.opportunities.list": { opportunities: [opp({ up_to_pct: 15 })] }, "promotions.list": [] } })
    const b: any = (await f.skill.evaluate!(f.ctx)).breaches[0]
    expect(b.data.advice.prepared[0]).toMatchObject({ capability: "promotions.create", input: { code: "BH-NATIONAL-DAY-2026", type: "percentage", value: 10, activate: false } })
    expect(b.data.advice.what.en).toContain("10%")
    expect(b.data.advice.why.en).toContain("15%")
    const low = fake("marketing.seasonal_offer_draft", { caps: { "campaigns.opportunities.list": { opportunities: [opp({ up_to_pct: 5 })] }, "promotions.list": [] } })
    expect(((await low.skill.evaluate!(low.ctx)).breaches[0].data as any).advice.prepared[0].input).toMatchObject({ value: 5, activate: false })
    const set = fake("marketing.seasonal_offer_draft", { params: { suggested_pct: 20 }, caps: { "campaigns.opportunities.list": { opportunities: [opp({ up_to_pct: 15 })] }, "promotions.list": [] } })
    expect(((await set.skill.evaluate!(set.ctx)).breaches[0].data as any).advice.prepared[0].input).toMatchObject({ value: 15, activate: false })
    const none = fake("marketing.seasonal_offer_draft", { caps: { "campaigns.opportunities.list": { opportunities: [opp(null)] }, "promotions.list": [] } })
    expect((await none.skill.evaluate!(none.ctx)).breaches).toEqual([])
    const have = fake("marketing.seasonal_offer_draft", { caps: { "campaigns.opportunities.list": { opportunities: [opp({ up_to_pct: 15 })] }, "promotions.list": [{ code: "GULF-BH-NATIONAL-DAY-2026" }] } })
    expect((await have.skill.evaluate!(have.ctx)).breaches).toEqual([])
  })
})

describe("marketing.promotion_performance and marketing.sales_opportunities", () => {
  it("flags only old active codes that no order used; per code, never summed", async () => {
    const list = [{ id: "p1", code: "A-OLD", status: "active", created_at: "2026-08-01T00:00:00Z" }, { id: "p2", code: "A-USED", status: "active", created_at: "2026-08-01T00:00:00Z" }, { id: "p3", code: "A-NEW", status: "active", created_at: "2026-12-01T00:00:00Z" }, { id: "p4", code: "A-DRAFT", status: "draft", created_at: "2026-08-01T00:00:00Z" }, { id: "p5", code: "A-NODATE", status: "active", created_at: null }]
    const f = fake("marketing.promotion_performance", { caps: { "promotions.list": list, "promotions.performance": { promotions: [{ code: "A-USED", orders: 3, currency_code: "bhd" }] } } })
    const ev = await f.skill.evaluate!(f.ctx)
    expect(ev.breaches.map((b) => b.subject_key)).toEqual(["marketing.promotion_unused:p1"])
    expect((ev.breaches[0].data as any).advice.prepared[0]).toMatchObject({ capability: "promotions.set_status", input: { id: "p1", status: "inactive" } })
    const none = fake("marketing.promotion_performance", { caps: { "promotions.list": list } })
    expect((await none.skill.evaluate!(none.ctx)).breaches).toEqual([])
  })
  it("features rising in-stock products only, in units", async () => {
    const rows = (a: number, b: number) => ({ products: [{ product_id: "pa", title: "A", units: a, currency_code: "bhd" }, { product_id: "pb", title: "B", units: b, currency_code: "bhd" }] })
    const f = fake("marketing.sales_opportunities", { caps: {
      "reports.product_performance": (i: any) => (i.from < "2026-11-01" ? rows(4, 10) : rows(12, 12)),
      "catalog.products.get": (i: any) => ({ id: i.id, title: i.id, status: "published", stock_state: i.id === "pb" ? "out_of_stock" : "in_stock" }),
    } })
    const ev = await f.skill.evaluate!(f.ctx)
    expect(ev.breaches.map((b) => b.subject_id)).toEqual(["pa"])
    expect((ev.breaches[0].data as any).advice.supporting.every((x: any) => !x.source || x.source === "commerce_estimate")).toBe(true)
  })
})

describe("marketing.seasonal_outlook", () => {
  it("sends the next moments with approximate Hijri dates on the chosen day, and is silent otherwise", async () => {
    const items = [item("bh_national_day", 2026), item("ramadan", 2027)]
    const f = fake("marketing.seasonal_outlook", { caps: { "calendar.upcoming": { items } }, at: new Date("2026-12-01T06:00:00Z") })
    await f.skill.run!(f.ctx)
    expect(f.notified).toHaveLength(1)
    expect(f.notified[0].n.body.en).toMatch(/approximate/i)
    expect(f.notified[0].n.body.ar).toMatch(AR)
    expect(isKnownTarget(f.notified[0].n.data.target.screen)).toBe(true)
    const g = fake("marketing.seasonal_outlook", { caps: { "calendar.upcoming": { items } } })
    expect((await g.skill.run!(g.ctx)).decision).toMatchObject({ skipped: "not_the_day" })
  })
})
