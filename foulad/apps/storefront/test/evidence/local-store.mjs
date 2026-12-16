/**
 * A local storefront for evidence runs (Lighthouse, axe): the real Worker bundle answering over HTTP, backed by the
 * offline fixture backend with a 60-product catalog, two categories, a logo and content pages. No external requests:
 * images are generated PNGs served from the same origin and no web font is requested.
 *
 *   import { startLocalStore } from "./local-store.mjs"; const s = await startLocalStore(4310); ... await s.close()
 */
import http from "node:http"
import zlib from "node:zlib"
import { storefront, product } from "../helpers/harness.mjs"

const crc = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 } return (b) => { let c = ~0; for (const x of b) c = t[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0 } })()
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]) }
/** A solid-colour PNG of the given size (a stand-in for a product photo). */
export function png(size, [r, g, b]) {
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())])
  const raw = Buffer.concat(Array.from({ length: size }, () => row))
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
}

const ITEMS = [["Tea", "شاي"], ["Coffee", "قهوة"], ["Honey", "عسل"], ["Dates", "تمر"], ["Rice", "أرز"], ["Oud", "عود"], ["Candle", "شمعة"], ["Mug", "كوب"], ["Scarf", "وشاح"], ["Umbrella", "مظلة"],
  ["Saffron", "زعفران"], ["Soap", "صابون"], ["Pen", "قلم"], ["Bag", "حقيبة"], ["Incense", "بخور"], ["Perfume", "عطر"], ["Notebook", "دفتر"], ["Cardamom", "هيل"], ["Olive Oil", "زيت زيتون"], ["Book", "كتاب"]]
export const CATEGORIES = [{ id: "pcat_a", name: "Pantry", name_ar: "المؤن" }, { id: "pcat_b", name: "Gifts", name_ar: "هدايا" }]

export async function startLocalStore(port) {
  const base = `http://localhost:${port}`
  const sf = await storefront({ origin: base })
  const b = sf.backend
  b.tenant.name = "Evidence Shop"; b.tenant.name_ar = "متجر الأدلة"; b.tenant.default_locale = "en"
  b.tenant.theme = { font_latin: "System", font_arabic: "System", colors: { primary: "#1f2937", accent: "#1d4ed8" } }
  b.tenant.vat_registered = false; b.tenant.charges_vat = false
  b.categories = CATEGORIES
  b.products = Array.from({ length: 60 }, (_, i) => {
    const [en, ar] = ITEMS[i % ITEMS.length]
    const n = Math.floor(i / ITEMS.length) + 1
    return product(`item-${String(i).padStart(2, "0")}`, ((i * 37) % 60) + 1, i % 4 === 3 ? 0 : 6, {
      title: `${en} ${n}`, description: `${en} number ${n}, a sample product for the evidence run.`,
      metadata: { title_ar: `${ar} ${n}`, description_ar: `${ar} رقم ${n}، منتج تجريبي لتشغيل الأدلة.` }, categories: [CATEGORIES[i % 2]],
      thumbnail: `${base}/img/${i % 6}.png`, images: [{ url: `${base}/img/${i % 6}.png` }], updated_at: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
    })
  })
  b.site = { mode: "published", config: {
    branding: { logo_url: `${base}/img/logo.png`, store_name: { en: "Evidence Shop", ar: "متجر الأدلة" } },
    contact: { phone: "+973 1700 0000", email: "hello@evidence.test", address: { en: "Road 1, Manama", ar: "طريق 1، المنامة" } },
    navigation: { header: [{ label: { en: "About us", ar: "من نحن" }, href: "/pages/about" }], footer: [{ label: { en: "Returns", ar: "الإرجاع" }, href: "/pages/returns" }] },
    pages: [
      { slug: "about", title: { en: "About us", ar: "من نحن" }, sections: [{ type: "text", id: "t1", title: { en: "Our story", ar: "قصتنا" }, body: { en: "We sell everyday goods.", ar: "نبيع حاجات الحياة اليومية." } }] },
      { slug: "returns", title: { en: "Returns", ar: "الإرجاع" }, sections: [{ type: "text", id: "t2", title: { en: "Returns policy", ar: "سياسة الإرجاع" }, body: { en: "Contact us within 7 days.", ar: "تواصل معنا خلال 7 أيام." } }] },
    ],
    home: { sections: [
      { type: "hero", id: "h", title: { en: "Everyday goods", ar: "حاجات الحياة اليومية" }, subtitle: { en: "Delivered across Bahrain", ar: "نوصلها في كل البحرين" } },
      { type: "features", id: "f", items: [{ icon: "delivery", title: { en: "Delivery", ar: "توصيل" }, text: { en: "Across Bahrain", ar: "في البحرين" } }, { icon: "payment", title: { en: "Cash on delivery", ar: "الدفع عند التوصيل" } }, { icon: "gift", title: { en: "Gifts", ar: "هدايا" } }] },
      { type: "product_collection", id: "p", title: { en: "New arrivals", ar: "وصل حديثا" }, limit: 8 },
    ] },
  } }
  // The harness swaps globalThis.fetch while a request runs, so requests are answered one at a time.
  let chain = Promise.resolve()
  const answer = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run }
  const colours = [[148, 163, 184], [125, 211, 252], [167, 243, 208], [253, 224, 71], [252, 165, 165], [196, 181, 253]]
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, base)
    const m = /^\/img\/(logo|\d)\.png$/.exec(u.pathname)
    if (m) { res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=3600" }); return res.end(png(m[1] === "logo" ? 64 : 480, m[1] === "logo" ? [255, 255, 255] : colours[Number(m[1])])) }
    answer(() => sf.get(u.pathname + u.search, { headers: { accept: req.headers.accept ?? "*/*" } })).then((r) => {
      const h = { "content-type": r.headers.get("content-type") ?? "text/html; charset=utf-8" }
      if (r.location) h.location = r.location
      res.writeHead(r.status, h); res.end(r.html)
    }, (e) => { res.writeHead(500); res.end(String(e)) })
  })
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok))
  return { base, backend: b, close: () => new Promise((ok) => server.close(ok)) }
}

/** The eight page types of criterion 3, as paths (the language is chosen with ?lang=). */
export const PAGE_TYPES = [
  ["home", "/"], ["list", "/products"], ["category", "/products?category=pcat_a"], ["product-in-stock", "/products/item-00"],
  ["product-sold-out", "/products/item-03"], ["search", "/products?q=tea"], ["no-results", "/products?q=zzzz"], ["content-page", "/pages/about"],
]
/** Also checked by axe, not scored by Lighthouse: the bare search landing page is noindex on purpose (is-crawlable would fail it). */
export const EXTRA_PAGES = [["search-landing", "/search"]]
export const withLang = (path, lang) => path + (path.includes("?") ? "&" : "?") + `lang=${lang}`
