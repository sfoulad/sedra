/** SFX-20: every section type in the website schema has a renderer; booking sections render and link. */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { storefront, tags } from "../helpers/harness.mjs"

const schema = readFileSync(new URL("../../../backend/src/lib/foulad/website.ts", import.meta.url), "utf8")
const types = [...schema.matchAll(/sec\("([a-z_]+)"/g)].map((m) => m[1])
const site = readFileSync(new URL("../../src/site.tsx", import.meta.url), "utf8")

test("contract: every section type in the website schema has a case in the renderer", () => {
  assert.ok(types.length >= 16, `found ${types.length} section types`)
  const missing = types.filter((t) => !site.includes(`case "${t}"`))
  assert.deepEqual(missing, [])
})

const SAMPLE = {
  hero: { title: { en: "Hello" } }, announcement: { text: { en: "Note" } }, product_collection: { title: { en: "Picks" } },
  service_list: { title: { en: "Our services" } }, booking_cta: { title: { en: "Book a visit" }, service_id: "svc_1" },
  text: { title: { en: "About" }, body: { en: "Body" } }, image_banner: { image_url: "https://img.test/b.jpg", title: { en: "Banner" } },
  locations: { title: { en: "Find us" } }, contact: { title: { en: "Reach us" } }, faq: { items: [{ q: { en: "Q?" }, a: { en: "A." } }] },
  gallery: { title: { en: "Gallery" }, images: [{ url: "https://img.test/g.jpg" }] }, features: { title: { en: "Why us" }, items: [{ title: { en: "Fast" } }] },
  split: { title: { en: "Story" }, image_url: "https://img.test/s.jpg" }, category_grid: { title: { en: "Shop by category" } },
  testimonials: { title: { en: "Reviews" }, items: [{ quote: { en: "Great" }, author: { en: "Ali" } }] }, cta_band: { title: { en: "Join" }, cta: { label: { en: "Go" }, href: "/products" } },
}

test("every schema section type renders visible content with sample data", async () => {
  const sf = await storefront()
  sf.backend.categories = [{ id: "pcat_1", name: "Lamps", name_ar: "مصابيح" }]
  sf.backend.services = [{ id: "svc_1", name: "Haircut", name_ar: "قص شعر", duration_min: 30, price: "5.000", currency_code: "bhd" }]
  sf.backend.site = { mode: "published", config: { contact: { whatsapp: "+973 3300 0000", phone: "+973 1700 0000" }, home: { sections: types.map((t) => ({ type: t, ...(SAMPLE[t] ?? {}) })) } } }
  const { text } = await sf.get("/")
  for (const t of types) {
    const probe = { product_collection: "in stock a", category_grid: "Lamps", service_list: "Haircut", locations: "Find us", contact: "Reach us", faq: "Q?", features: "Fast" }[t] ?? Object.values(SAMPLE[t] ?? {}).map((v) => v?.en).find(Boolean)
    assert.ok(probe && text.includes(probe), `${t} renders (${probe})`)
  }
})

test("service list shows name, duration and price; booking CTA links to WhatsApp with the service, else to a call", async () => {
  const sf = await storefront()
  sf.backend.services = [{ id: "svc_1", name: "Haircut", name_ar: "قص شعر", duration_min: 30, price: "5.000", currency_code: "bhd" }]
  sf.backend.site = { mode: "published", config: { contact: { whatsapp: "+973 3300 0000" }, home: { sections: [{ type: "service_list" }, { type: "booking_cta", title: { en: "Book" }, service_id: "svc_1" }] } } }
  const r = await sf.get("/", { lang: "ar" })
  assert.ok(r.text.includes("قص شعر") && r.text.includes("30 دقيقة"))
  assert.equal(tags(r.html, /href="https:\/\/wa\.me\/97333000000\?text=/).length, 2, "list and CTA both offer booking")
  assert.equal(tags(r.html, /href="https:\/\/wa\.me\/97333000000\?text=[^"]*%D9%82%D8%B5/).length, 1, "the CTA names its service")
  const sf2 = await storefront()
  sf2.backend.site = { mode: "published", config: { contact: { phone: "+973 1700 0000" }, home: { sections: [{ type: "booking_cta", title: { en: "Book" } }] } } }
  assert.match((await sf2.get("/")).html, /<a class="btn" href="tel:\+97317000000">Call to book/)
})

test("without services or contact, booking sections leave no dead link and no empty list", async () => {
  const sf = await storefront()
  sf.backend.site = { mode: "published", config: { home: { sections: [{ type: "service_list", title: { en: "Our services" } }, { type: "booking_cta", title: { en: "Book" } }] } } }
  const r = await sf.get("/")
  assert.doesNotMatch(r.html, /Our services|wa\.me|tel:/)
})
