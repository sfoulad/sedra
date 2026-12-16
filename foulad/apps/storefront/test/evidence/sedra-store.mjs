/**
 * A local Sedra-theme storefront for the visual self-check: the real Worker bundle over HTTP, backed by the offline
 * fixture backend, with the Sedra preset of the chosen industry (bundled from Core) and PREVIEW-ONLY sample products
 * (fixtures/sedra-preview.mjs). No external requests except optional web fonts.
 */
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { storefront, product, cartFixture } from "../helpers/harness.mjs"
import { corePresets, SAMPLE, photoSvg } from "../fixtures/sedra-preview.mjs"

/** The optimised default photographs that ship with the platform (uploaded to media.sedra.one/media/platform/sedra-theme/). */
const PLATFORM_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../media/platform/sedra-theme")

export async function sedraSite(presetId, { reservations = presetId === "services" || presetId === "beauty", base } = {}) {
  const core = await corePresets()
  const preset = core.SEDRA_PRESETS[presetId]
  const sample = SAMPLE[presetId]
  const categories = sample.cats.map(([en, ar], i) => ({ id: `pcat_${i + 1}`, name: en, name_ar: ar }))
  const home = core.sedraSections(preset, {
    name: { en: sample.store[0], ar: sample.store[1] }, productCount: sample.items.length,
    categories: categories.map((c) => ({ id: c.id, name: { en: c.name, ar: c.name_ar } })),
    features: [{ icon: "delivery", title: { en: "Delivery across Bahrain", ar: "توصيل داخل البحرين" } }, { icon: "pickup", title: { en: "Pickup in store", ar: "استلام من المتجر" } }, { icon: "payment", title: { en: "Cash on delivery", ar: "الدفع عند التوصيل" } }],
    reservations, reachable: true,
  }).map((s, i) => ({ ...s, id: `sec_${String(i + 1).padStart(2, "0")}` }))
  const config = {
    branding: { store_name: { en: sample.store[0], ar: sample.store[1] }, ...core.sedraBranding(preset) },
    announcement: { en: "Free pickup today", ar: "استلام مجاني اليوم" },
    seo: {}, contact: { phone: "+973 1700 0000", whatsapp: "+973 3600 0000", email: "hello@example.test", address: { en: "Road 1, Manama", ar: "طريق 1، المنامة" }, opening_hours: { en: "Daily 9am to 10pm", ar: "يوميًا من 9 صباحًا إلى 10 مساءً" } },
    social: [{ network: "instagram", url: "https://instagram.com/example" }],
    navigation: { header: [{ id: "nav_1", label: { en: "About", ar: "من نحن" }, href: "/pages/about" }, { id: "nav_2", label: { en: "Contact", ar: "تواصل" }, href: "/#contact" }], footer: [{ id: "nav_3", label: { en: "Delivery and returns", ar: "التوصيل والإرجاع" }, href: "/pages/about" }] },
    footer: { show_locations: false },
    home: { sections: home },
    pages: [{ slug: "about", title: { en: "About", ar: "من نحن" }, sections: [{ type: "text", id: "sec_about", title: { en: "Our story", ar: "قصتنا" }, body: { en: "Sample page text for the preview.", ar: "نص تجريبي للصفحة في المعاينة." } }] }],
  }
  // The default photographs are platform files on media.sedra.one; the local store serves the real optimised files.
  const swap = (v) => JSON.parse(JSON.stringify(v).replaceAll("https://media.sedra.one/media/platform/sedra-theme/", `${base ?? ""}/platform/`))
  if (base) { config.home.sections = swap(config.home.sections) }
  const manifest = { version: 1, variants: { header: "classic", hero: "classic", product_card: "classic", product_collection: "classic", category_grid: "classic", features: "classic", announcement: "classic" }, limits: { banner_max_height_mobile_px: 220, announcement_max_chars: 90, featured_max_products: 12 }, min_storefront_variants: 2 }
  return { core, preset, sample, categories, site: { mode: "published", version: 1, theme: { id: "sedra", version: 1, layout: "grid", manifest }, config } }
}

export async function startSedraStore(port, presetId = "retail", opts = {}) {
  const base = `http://localhost:${port}`
  const sf = await storefront({ origin: base })
  const b = sf.backend
  const { sample, categories, site } = await sedraSite(presetId, { ...opts, base })
  b.tenant.name = sample.store[0]; b.tenant.name_ar = sample.store[1]; b.tenant.demo_data = false; b.tenant.default_locale = "en"
  b.tenant.vat_registered = false; b.tenant.charges_vat = false
  b.categories = categories
  b.products = sample.items.map(([en, ar, price], i) => product(`item-${i + 1}`, price, i === 4 ? 0 : 12, { title: en, description: `${en}. Sample description for the preview.`, metadata: { title_ar: ar, description_ar: `${ar}. وصف تجريبي للمعاينة.` }, categories: [categories[i % categories.length]], thumbnail: opts.noPhotos ? null : `${base}/img/${i}.svg`, images: opts.noPhotos ? [] : [{ url: `${base}/img/${i}.svg` }, { url: `${base}/img/${i + 1}.svg` }] }))
  b.site = site
  if (opts.reservations ?? (presetId === "services" || presetId === "beauty")) b.services = [{ id: "svc_1", name: "Consultation", name_ar: "استشارة", description: "A first conversation", description_ar: "جلسة أولى", duration_min: 30, price: 15, currency_code: "bhd" }, { id: "svc_2", name: "Follow-up session", name_ar: "جلسة متابعة", duration_min: 45, price: 25, currency_code: "bhd" }]
  b.carts.cart_1 = cartFixture({ items: [
    { id: "li_1", title: "Default", product_title: sample.items[0][0], quantity: 2, unit_price: sample.items[0][2], variant_id: "var_item-1", thumbnail: `${base}/img/0.svg`, variant: { id: "var_item-1", manage_inventory: true, inventory_quantity: 8, product: { metadata: { title_ar: sample.items[0][1] } } } },
    { id: "li_2", title: "Default", product_title: sample.items[1][0], quantity: 1, unit_price: sample.items[1][2], variant_id: "var_item-2", thumbnail: `${base}/img/1.svg`, variant: { id: "var_item-2", manage_inventory: true, inventory_quantity: 3, product: { metadata: { title_ar: sample.items[1][1] } } } },
  ] })
  let chain = Promise.resolve()
  const answer = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, base)
    const pf = /^\/platform\/([a-z0-9-]+\.webp)$/.exec(u.pathname)
    if (pf && PLATFORM_DIR && fs.existsSync(path.join(PLATFORM_DIR, pf[1]))) { res.writeHead(200, { "content-type": "image/webp", "cache-control": "max-age=3600" }); return res.end(fs.readFileSync(path.join(PLATFORM_DIR, pf[1]))) }
    const m = /^\/img\/(\d+)\.svg$/.exec(u.pathname)
    if (m) { res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "max-age=3600" }); return res.end(photoSvg(presetId, Number(m[1]))) }
    answer(() => sf.get(u.pathname + u.search, { cookie: req.headers.cookie, headers: { accept: req.headers.accept ?? "*/*" } })).then((r) => {
      const h = { "content-type": r.headers.get("content-type") ?? "text/html; charset=utf-8" }
      if (r.location) h.location = r.location
      res.writeHead(r.status, h); res.end(r.html)
    }, (e) => { res.writeHead(500); res.end(String(e)) })
  })
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok))
  return { base, backend: b, close: () => new Promise((ok) => server.close(ok)) }
}
